# How MarketUp Works: Data Pipeline, Filtering Rules & AI Layer

This document explains how **MarketUp** ingests NSE market data, cleans and filters it through deterministic technical rules, passes shortlisted candidates to **Gemini AI**, stores everything locally in **SQLite**, and tracks paper-trade outcomes.

> **Core Philosophy:** The system never executes real broker orders and never tries to predict exact future prices. It uses a **Hybrid AI Funnel** to filter ~200 Nifty stocks down to a small shortlist using strict math first, then asks an LLM to sanity-check the shortlist against recent news.

---

## 1. End-to-End Architecture & Data Flow

```mermaid
flowchart TD
    U["Universe Input: nifty200.csv (200 NSE stocks) or Watchlist (5 stocks)"] --> D["yfinance Batch Download (2y, 1d OHLCV, chunks of 40)"]
    D --> C["Data Cleaning & Validation (drop NaN/<=0, dedupe dates, require >=210 trading days)"]
    C --> S["Phase 3: Strategy A Rule Engine (backend/scanner.py)"]

    S -->|"All 4 rule groups pass"| Q["Qualified Candidates (max 10, ranked by score)"]
    S -->|"3 of 4 rule groups pass"| NM["Near-Miss Watch (max 10, diagnostic view)"]

    Q --> DB1[("SQLite: scan_cache")]
    NM --> DB1

    DB1 -->|"Selected pool (Qualified or Near-Miss)"| N["yfinance News Fetch (3-5 recent headlines per ticker)"]
    N --> P["Build Compact Technical + News JSON Payload"]
    P --> G["Phase 4: Gemini API (google-genai, structured JSON schema)"]
    G --> V["Post-Processing Guardrails (drop hallucinated tickers, check SL < Entry < Target)"]
    V --> DB2[("SQLite: ai_signals_cache")]

    DB2 --> UI["React Dashboard (Daily AI Signals Tab)"]
    UI -->|"1-click Track as Paper Trade"| T["POST /api/trades"]
    T --> DB3[("SQLite: paper_trades")]

    DB3 --> E["POST /api/trades/evaluate (fetches daily High/Low since created_at)"]
    E --> DB3
    DB1 --> CH["Lightweight Charts v5 (Candles + S/R, Entry, SL, Target lines)"]
    DB3 --> CH
```

---

## 2. How Market Data Is Ingested & Cleaned

MarketUp pulls free End-of-Day (EOD) daily candles from Yahoo Finance via `yfinance` — there are no paid data feeds or intraday streams.

| Area | Source File | How Data Is Treated |
| :--- | :--- | :--- |
| **Charting Candles** | [main.py](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/main.py) | `GET /api/candles/{ticker}?period=1y` fetches `1d` bars (`3mo`/`6mo`/`1y`/`2y`). Normalizes ticker uppercase (allows `&` for `M&M.NS`, `M&MFIN.NS`, `GVT&D.NS`), rejects invalid formats (`400`), sorts ascending by `"YYYY-MM-DD"`, drops duplicate dates (keeping latest), removes `NaN`/`inf`/`<=0` prices, rounds OHLC to 2 decimals, and clamps `high >= max(open, close)` and `low <= min(open, close)`. |
| **Retired Tickers** | [main.py](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/main.py) | Yahoo Finance retired `TATAMOTORS.NS` after the Oct 2025 demerger. The watchlist uses `TMPV.NS` (*Tata Motors Passenger Vehicles*), and `TMCV.NS` (*Tata Motors Ltd / Commercial Vehicles*) also works. Requesting `TATAMOTORS.NS` or `TATAMOTORS.BO` returns a clear `404` demerger hint rather than substituting another stock's data. |
| **Scanner Universe** | [nifty200.csv](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/nifty200.csv) | Official 200-stock NSE Nifty 200 list normalized to `ticker,name,sector` with `.NS` suffixes. |
| **Scanner History** | [scanner.py](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/scanner.py) | Downloads **2 years (`period="2y"`)** of dividend/split-adjusted daily candles (`auto_adjust=True`) in chunks of **40 tickers** so the **200-day EMA** has enough warm-up history. Any stock with fewer than **210 trading days** is skipped cleanly. |
| **News Headlines** | [ai_analyst.py](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/ai_analyst.py) | Reads `yf.Ticker(ticker).news` (handles both `yfinance 1.x` nested `content` objects and legacy flat dicts), deduplicates titles case-insensitively, appends publisher and `YYYY-MM-DD` date, and keeps up to **5** headlines. |

---

## 3. How the Rule Engine Filters Data (Strategy A — Support Bounce)

Implemented in [scanner.py](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/scanner.py), every stock runs sequentially through **5 deterministic stages** (grouped into 4 top-level rule checks: `trend`, `location`, `confirmation`, `rr_gate`).

```mermaid
flowchart TD
    A["Clean Daily OHLCV (>= 210 trading days)"] --> R1["1. Detect Historical S/R Zones (scipy.signal.find_peaks on last 252 bars, excluding today)"]
    R1 --> R2{"2. Trend Filter: Close > EMA(200) OR Sideways Range?"}
    R2 -->|"No"| X1["Fail Trend"]
    R2 -->|"Yes"| R3{"3. Location Filter: Close 1.0%-3.0% above multi-touch Support (>=2 touches)?"}
    R3 -->|"No"| X2["Fail Location"]
    R3 -->|"Yes"| R4{"4. Confirmation: Green Candle AND RSI(14) Curl (35-50) AND Vol >= 1.2x?"}
    R4 -->|"No"| X3["Fail Confirmation"]
    R4 -->|"Yes"| R5{"5. Risk-to-Reward: Target 7%-15% upside below Resistance AND R:R >= 2.0x?"}
    R5 -->|"No"| X4["Fail R:R Gate"]
    R5 -->|"Yes"| PASS["QUALIFIED (passed_all = true) -> Score & Rank Top 10"]

    X1 --> NM{"Passed >= 3 of 4 rule groups?"}
    X2 --> NM
    X3 --> NM
    X4 --> NM
    NM -->|"Yes"| NEAR["NEAR-MISS WATCH (diagnostic only)"]
    NM -->|"No"| DROP["Filtered Out"]
```

### Exact Filter Parameters

| Stage | Constant in `scanner.py` | Value | What It Does & Why |
| :--- | :--- | :--- | :--- |
| **Warm-up** | `MIN_HISTORY_BARS` | `210` bars | Ensures EMA(200) and RSI(14) are stabilized before evaluating. |
| **Batching** | `DOWNLOAD_CHUNK_SIZE` | `40` tickers | Prevents Yahoo Finance throttling while keeping scans fast (~12–15s for Nifty 200). |
| **Zone Lookback** | `ZONE_LOOKBACK_BARS` | `252` bars | Uses ~1 trading year of history, **excluding the latest bar** so today's candle cannot create its own support/resistance zone. |
| **Swing Pivots** | `PEAK_DISTANCE` | `5` bars | Minimum gap between consecutive swing highs or swing lows. |
| **Pivot Strength** | `PEAK_PROMINENCE_LOG` | `0.02` (~2%) | Uses `scipy.signal.find_peaks` on **log prices** (`log(High)` and `-log(Low)`) so a ₹100 stock and a ₹20,000 stock are filtered identically. |
| **Zone Clustering** | `ZONE_CLUSTER_TOL` | `0.018` (1.8%) | Merges swing prices within 1.8% of the running cluster mean into a `{low, high, center, touches}` zone (matches BRD's 1.5%–2% band). |
| **Trend (Sideways)** | `SIDEWAYS_EMA_BAND` / `SIDEWAYS_EMA_SPREAD` | `±3%` / `≤4%` | Passes if `close > EMA(200)`, **or** if price is within ±3% of EMA(200) while `|EMA(50) - EMA(200)| / EMA(200) <= 4%`. Rejects clear downtrends. |
| **Support Touches** | `MIN_SUPPORT_TOUCHES` | `2` touches | Requires historical validation — ignores single random dips. |
| **Location Band** | `SUPPORT_DIST_MIN_PCT` – `MAX_PCT` | `1.0%` – `3.0%` | Measures `(close - support.center) / support.center`. Too far above (>3%) means chasing; below zone means broken support. |
| **Candle Color** | Green daily candle | `close > open` | Confirms buyers stepped in on the latest session. |
| **RSI(14) Curl** | `RSI_PERIOD`, `RSI_PREV_MIN/MAX`, `RSI_CURR_MAX` | `14`, `35–50`, `<=58` | Wilder's RSI (matches TradingView): `rsi_curr > rsi_prev` (turning up), starting from `35 <= rsi_prev <= 50`, and not already stretched past `58`. |
| **Volume Spike** | `VOL_LOOKBACK` / `VOL_MIN_RATIO` | `20` days / `>=1.2x` | Compares today's volume against the **prior 20 sessions** (excluding today so a huge spike doesn't distort its own average). |
| **Stop-Loss** | `STOP_LOSS_BUFFER_PCT` | `2.5%` | Sets `stop_loss = support.low * 0.975` (midpoint of BRD's 2%–3% buffer below support). |
| **Target** | `RESISTANCE_FRONT_RUN_PCT` | `0.5%` | Sets `target = resistance.center * 0.995` to front-run sellers just below the next resistance zone (prefers multi-touch resistance). |
| **Upside Window** | `TARGET_UPSIDE_MIN_PCT` – `MAX_PCT` | `7.0%` – `15.0%` | Focuses strictly on 1–2 month swing targets. |
| **R:R Gate** | `MIN_RISK_REWARD` | `>= 2.0x` | Computes `(target - close) / (close - stop_loss)`. Rejects any setup risking ₹1 to make less than ₹2. |

### Ranking Score (0–100)

Candidates are ranked deterministically in `_compute_score(...)`:
- `+12` points per top-level rule group passed (`trend`, `location`, `confirmation`, `rr_gate` — max **48**)
- `+8` points if `above_ema200` (or `+4` if `sideways_range`)
- `+3` points per support touch (capped at 5 touches — max **15**)
- `+4` points per `1.0x` volume ratio above `1.0x` (capped at `2.5` above — max **10**)
- `+3.5` points per `1.0x` Risk-to-Reward ratio (capped at `4.5x` — max **15.75**)
- Total capped at `100.0`, returning at most **10** shortlisted setups (`max_candidates=10`).

---

## 4. What the AI Does With the Filtered Data

The AI layer in [ai_analyst.py](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/ai_analyst.py) does **not** scan all 200 stocks — it only evaluates the shortlisted setups (up to **10** items) in **one batched Gemini request** to stay well within free-tier quotas.

### A. Model & Reliability Config
- **Default model:** `gemini-3.5-flash-lite` (verified live on your free-tier key; `gemini-2.5-flash` is retired for new users).
- **Fallback chain on transient `503`/`504`/`429`:** `configured_model` → `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → `gemini-3.8-flash` (`30s` timeout per call).
- **Temperature:** `0.1` (low randomness for consistent, structured analysis).
- **Config loading:** Reads `backend/.env` live via `dotenv_values()` on every call so changes apply without restarting the server.

### B. Exact Input Payload Sent to Gemini
For each shortlisted stock, `build_candidate_payload(...)` sends:
- Identity: `ticker`, `company`, `sector`, `as_of_date`
- Price & levels: `current_price`, `support_zone`, `resistance_zone`, `distance_from_support_pct`
- Momentum & trend: `rsi_14_prev`, `rsi_14_curr`, `ema_50`, `ema_200`, `trend_regime`, `volume_ratio_vs_20d_avg`
- Rule-engine trade plan: `suggested_stop_loss`, `suggested_target`, `risk_reward`
- Rule status: `passed_all_strategy_a_rules`, `failed_rules`
- News context: `recent_news_headlines` (up to 5 recent Yahoo Finance headlines with publisher and date)

### C. Prompt Decision Rules
Gemini is instructed strictly **not to invent prices or news**, and to assign one of three verdicts:
- **`BUY`**: Strong multi-touch support bounce, healthy trend/location, volume confirmation, `R:R >= 2.0`, and no severe negative news (earnings miss, fraud, regulatory shock, downgrade).
- **`WATCH`**: Constructive setup near support that still lacks confirmation (e.g., red candle, weak volume, falling RSI) or carries minor news uncertainty.
- **`SKIP`**: Poor risk-to-reward, weak/broken structure, or adverse headline risk.

### D. Strict Structured JSON Output (Pydantic Schema)
Using `google-genai` `response_mime_type="application/json"` and `response_schema=list[AISignal]`, Gemini must return objects with these exact fields:

```json
{
  "ticker": "TCS.NS",
  "call": "WATCH",
  "entry_zone": "2410 - 2435",
  "stop_loss": 2347.99,
  "target": 2729.28,
  "confidence": 5,
  "reason": "Price is hovering near the multi-touch support zone with stable macroeconomic IT sentiment, but requires volume confirmation and an RSI reversal before a confirmed entry."
}
```

### E. Post-Processing Guardrails (Before Showing in UI)
Even though Gemini obeys the schema, the backend never trusts LLM output blindly:
1. **Hallucinated-ticker filter:** Drops any ticker not present in the input shortlist and deduplicates repeats.
2. **Comma-safe midpoint parsing:** Extracts the midpoint from `entry_zone` (e.g., `"₹1,220 - ₹1,235"` → `1227.5`) as `entry_price` for 1-click paper-trade tracking.
3. **Price sanity guard:** Verifies `stop_loss > 0`, `target > 0`, and `stop_loss < entry_price < target`; if Gemini returns inverted levels, falls back cleanly to the deterministic rule-engine levels.
4. **Deterministic ordering:** Sorts `BUY` → `WATCH` → `SKIP`, then by descending `confidence` (`1–10`).
5. **Transparency enrichment:** Attaches the exact `news_headlines` sent to Gemini, `risk_reward`, `rsi_curr`, and `volume_ratio` so you can verify why the AI gave that call.

*(Note: When a user clicks **"Track as Paper Trade"** in the Daily AI Signals tab, `SKIP` signals are disabled; `BUY` and `WATCH` signals write directly to `POST /api/trades` in SQLite.)*

---

## 5. How Paper-Trade Evaluation Works

Implemented in [database.py](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/database.py) and [main.py](file:///c:/Users/raj/Desktop/market/MarketUp-v1/backend/main.py):

```mermaid
sequenceDiagram
    participant UI as "React UI (Paper Trades Tab)"
    participant API as "FastAPI (/api/trades/evaluate)"
    participant DB as "SQLite (paper_trades)"
    participant YF as "Yahoo Finance (yfinance)"

    UI->>API: "POST /api/trades/evaluate"
    API->>DB: "Fetch all ACTIVE trades"
    Note over API: "Group by unique ticker (1 fetch per symbol)"
    API->>API: "Skip tickers where created_at >= today (IST)"
    API->>YF: "history(start=earliest_created_at, interval=1d)"
    YF-->>API: "Daily OHLC candles"

    loop "For each candle strictly AFTER created_at"
        Note over API: "Avoids look-ahead bias on entry day"
        alt "candle.low <= stop_loss (checked first)"
            API->>DB: "Mark LOSS, closed_at=candle.time, pnl% = (SL-Entry)/Entry"
        else "candle.high >= target_price"
            API->>DB: "Mark WIN, closed_at=candle.time, pnl% = (Target-Entry)/Entry"
        end
    end

    API-->>UI: "Return updated trades + Win Rate %, Active Count, Avg Return %"
```

**Why check `stop_loss` before `target_price`?** If a volatile candle hits both levels on the same day, daily bars cannot tell which occurred first. Checking `stop_loss` first prevents overly optimistic win rates.

**Local SQLite Tables (`backend/swing_scanner.db`, gitignored):**
- `paper_trades`: Every logged virtual trade (`ACTIVE` | `WIN` | `LOSS` | `EXPIRED`), entry/SL/target, dates, PnL %, and reason.
- `scan_cache`: Most recent Strategy A scan result (`id = 1`) so page reloads stay instant.
- `ai_signals_cache`: Most recent Daily AI Signals response (`id = 1`).

---

## 6. Real Example From Your Live Smoke Test

On **2026-12-24** (a low-liquidity holiday session), running the 5-stock watchlist through Strategy A produced:
- **Funnel:** `5` Universe → `5` Fetched → `2` Trend OK → `1` Near Support → `0` Confirmed → `0` R:R ≥ 2.0
- **`TCS.NS` landed in Near-Miss Watch** (`above_ema200`, near support, but failed: *Red daily candle*, *RSI 46.4→44.2*, *Volume 0.55x*).
- **Gemini (`gemini-3.5-flash-lite`) reviewed `TCS.NS` + 5 live IT headlines** and appropriately downgraded it to **`WATCH` (Confidence `5/10`)** rather than `BUY`, explicitly citing the missing volume confirmation and RSI reversal while noting stable IT macro headlines.

That illustrates how the two layers complement each other: **Python enforces exact numbers and risk math**, while **Gemini adds news context and qualitative synthesis** before anything enters your paper-trade log.
