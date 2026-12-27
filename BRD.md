# **Business Requirements Document (BRD): AI-Assisted NSE Swing Trading Scanner & Paper-Trade Tracker**

## **1\. Executive Summary**

This project is a personal, educational web application designed to identify high-probability **7%–15% swing trading setups** on Indian equities (NSE, starting with Nifty 200). Instead of executing live trades or attempting to predict exact future prices, the system operates as a **post-market daily signal generator and automated paper-trading tracker**.

It uses a **Hybrid AI Funnel**:

1. **Python Rule Engine** filters out 95% of market noise using deterministic technical analysis (Support/Resistance zones, trend, volume, RSI, Risk-to-Reward).  
2. **LLM Analyst Layer** evaluates only the top 5–10 shortlisted setups against recent news and market context to output structured BUY / WATCH / SKIP calls.  
3. **Paper-Trade Tracker** automatically evaluates every generated call against daily market prices to measure real win rates over 1–2 month holding periods.

---

## **2\. Scope & Non-Goals**

### **In Scope**

* **Market:** National Stock Exchange of India (NSE) equities using .NS ticker format (starting with a 5-stock dev watchlist, scaling to Nifty 200).  
* **Execution Cadence:** End-of-Day (EOD) batch analysis run after market close (post 3:30 PM IST).  
* **Paper Trading Only:** Virtual portfolio tracking of entry zones, stop-losses, targets, and win/loss outcomes.  
* **Cost Constraint:** Strictly ₹0 operational cost during development and testing (free market data, free-tier LLM API or local Ollama, local SQLite database).

### **Out of Scope (Non-Goals)**

* **No Live Broker Order Execution:** The app must never place real money orders.  
* **No Intraday / High-Frequency Scanning:** Daily (1d) candles only for MVP.  
* **No User Authentication / Multi-Tenancy:** Single-user local web application.

---

## **3\. System Architecture & Tech Stack**

| Layer | Technology | Implementation Notes for Coding Agent |
| :---- | :---- | :---- |
| **Frontend** | React \+ TypeScript \+ Vite | Dark-mode analytical dashboard. |
| **Charting** | lightweight-charts (v5.x) | **CRITICAL:** Must use v5 API (chart.addSeries(CandlestickSeries, options)). Do NOT use deprecated v4 methods like addCandlestickSeries(). |
| **Backend** | Python 3.11+ \+ FastAPI \+ Uvicorn | REST API serving candle data, scanner triggers, and paper-trade CRUD. |
| **Market Data** | yfinance | Fetch daily OHLCV via yf.Ticker(ticker).history(period="1y", interval="1d"). |
| **Technical Math** | pandas, numpy, scipy | Used in Phase 3 for pivot detection (scipy.signal.find\_peaks), EMA, and RSI. |
| **AI / LLM** | google-genai Python SDK \+ Pydantic | Free-tier Gemini model with strict Pydantic JSON schema structured outputs. |
| **Database** | SQLite (via SQLAlchemy or sqlite3) | Local file swing\_scanner.db for zero-config persistence. |

---

## **4\. Phased Implementation Roadmap**

Build the application strictly in phases. **Start with Phase 1 only** and verify all acceptance criteria before moving to Phase 2\.

### **Phase 1: Core Data Pipeline & Interactive Charting (CURRENT PRIORITY)**

* **Goal:** End-to-end connection between FastAPI (yfinance) and React (lightweight-charts).  
* **Backend Requirements:**  
  * GET /api/watchlist: Returns initial 5-stock NSE watchlist (RELIANCE.NS, TCS.NS, HDFCBANK.NS, INFY.NS, TATAMOTORS.NS).  
  * GET /api/candles/{ticker}?period=1y: Returns daily OHLCV candles formatted for Lightweight Charts (time as "YYYY-MM-DD", ascending order, no NaN/null values).  
  * CORS enabled for Vite dev server (http\://localhost:5173).  
* **Frontend Requirements:**  
  * Sidebar or top bar displaying clickable watchlist stocks.  
  * Responsive TradingView Lightweight Chart (CandlestickSeries) displaying 1 year of daily candles.  
  * Clean loading and error states when switching tickers.

### **Phase 2: Database & Automated Paper-Trade Tracker**

* **Goal:** Allow logging virtual trades and automatically tracking whether they hit Target or Stop-Loss.  
* **Database Schema (paper\_trades table):**  
  * id (PK), ticker (TEXT), strategy\_name (TEXT), call\_type (BUY \| WATCH), entry\_price (REAL), stop\_loss (REAL), target\_price (REAL), status (ACTIVE \| WIN \| LOSS \| EXPIRED), created\_at (DATE), closed\_at (DATE, nullable), pnl\_percent (REAL, nullable), ai\_reason (TEXT).  
* **Backend Requirements:**  
  * POST /api/trades: Create a new paper trade.  
  * GET /api/trades: List all paper trades with summary stats (Win Rate %, Active Count, Avg Return %).  
  * POST /api/trades/evaluate: Daily EOD evaluator that fetches latest daily High/Low/Close for all ACTIVE trades. If Low \<= stop\_loss, mark LOSS; if High \>= target\_price, mark WIN.  
* **Frontend Requirements:**  
  * Paper-Trade Log table with status badges and Win Rate summary cards.  
  * Clicking a trade opens the candlestick chart with horizontal price lines (series.createPriceLine) plotted for **Entry**, **Target**, and **Stop-Loss**.

### **Phase 3: Technical Rule Engine (Python Scanner)**

* **Goal:** Deterministic Python scanner that filters a Nifty 200 CSV watchlist down to 5–10 swing candidates.  
* **Strategy Rules (Strategy A — Support Bounce):**  
  1. **Zone Detection:** Identify historical swing lows/highs using scipy.signal.find\_peaks and cluster levels within 1.5%–2% into Support/Resistance zones.  
  2. **Trend Filter:** Price trading above 200-day EMA (or in a defined sideways range).  
  3. **Location Filter:** Current close within 1%–3% above a multi-touch Support zone.  
  4. **Confirmation:** Green daily candle, RSI(14) curling up from 35–50, Volume \$\\ge 1.2\\times\$ 20-day average.  
  5. **Risk-to-Reward Gate:** Stop-Loss set 2%–3% below Support; Target set just below next Resistance (7%–15% upside). Reject any setup with Reward / Risk \< 2.0.

### **Phase 4: LLM Analyst Layer**

* **Goal:** Validate the 5–10 shortlisted candidates from Phase 3 using Gemini API (google-genai).  
* **Input Payload to LLM:** Ticker, current price, detected Support/Resistance zones, RSI, EMA values, volume ratio, and 3–5 recent news headlines.  
* **Required Structured JSON Output (Pydantic Schema):**

```json
{
  "ticker": "TATAMOTORS.NS",
  "call": "BUY",
  "entry_zone": "920 - 935",
  "stop_loss": 885.0,
  "target": 1030.0,
  "confidence": 8,
  "reason": "Bouncing off 3-month support with 1.8x average volume; no negative earnings news."
}
```

* **Frontend Integration:** "Daily AI Signals" tab displaying today's calls with a 1-click **"Track as Paper Trade"** button.

---

## **5\. Recommended Directory Structure**

```
swing-scanner/
├── backend/
│   ├── main.py              # FastAPI entry point & routes
│   ├── database.py          # SQLite connection & models (Phase 2)
│   ├── scanner.py           # Technical rule engine (Phase 3)
│   ├── ai_analyst.py        # Gemini API structured output client (Phase 4)
│   ├── requirements.txt
│   └── .env                 # GEMINI_API_KEY (gitignored)
└── frontend/
    ├── src/
    │   ├── components/
    │   │   ├── StockChart.tsx
    │   │   └── TradeTable.tsx
    │   ├── services/
    │   │   └── api.ts
    │   └── App.tsx
    └── package.json
```

---

## **6\. Phase 1 Acceptance Criteria (Definition of Done)**

1. Running uvicorn main:app \--reload starts the FastAPI server without errors.  
2. GET \[http\://127.0.0.1:8000/api/candles/RELIANCE.NS\](http\://127.0.0.1:8000/api/candles/RELIANCE.NS) returns valid JSON containing at least 200 daily OHLC objects sorted chronologically.  
3. Running npm run dev launches the React app with zero TypeScript or console errors.  
4. Clicking any stock in the watchlist dynamically updates the TradingView Lightweight Chart with accurate candlesticks and properly resizes with the browser window.

---

**Sources**

1. [TradingView Lightweight Charts Tutorial: JavaScript v5 \- Articsledge](https://www.articsledge.com/post/tradingview-lightweight-charts-guide)  
2. [Getting started \| Lightweight Charts \- GitHub Pages](https://tradingview.github.io/lightweight-charts/docs/5.0)  
3. [API Reference \| Lightweight Charts \- GitHub Pages](https://tradingview.github.io/lightweight-charts/docs/api)