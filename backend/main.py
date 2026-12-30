from __future__ import annotations

import json
import math
import os
import re
import uuid
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

import pandas as pd
import yfinance as yf
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

import ai_analyst
import database
import scanner

ENV_PATH = Path(__file__).resolve().parent / ".env"
load_dotenv(ENV_PATH)

IST = timezone(timedelta(hours=5, minutes=30))


def _get_allowed_origins() -> list[str]:
    raw = (os.getenv("FRONTEND_URL") or "").strip()
    if raw:
        origins = [origin.strip().rstrip("/") for origin in raw.split(",") if origin.strip()]
        if origins:
            return origins
    return [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]


@asynccontextmanager
async def lifespan(_app: FastAPI):
    database.init_db()
    yield


app = FastAPI(
    title="NSE Swing Trading Scanner API",
    description="Phase 4 REST API serving NSE watchlist, daily OHLCV candles, SQLite paper-trade tracking, Strategy A scanner, and Gemini AI Analyst.",
    version="0.4.0",
    lifespan=lifespan,
)

# Allow configured FRONTEND_URL origin(s), defaulting to local Vite dev server
app.add_middleware(
    CORSMiddleware,
    allow_origins=_get_allowed_origins(),
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)

ALLOWED_PERIODS = {"1mo", "3mo", "6mo", "1y", "2y", "5y", "max"}
# Include '&' for real NSE tickers such as M&M.NS, M&MFIN.NS, and GVT&D.NS
TICKER_PATTERN = re.compile(r"^[A-Z0-9][A-Z0-9.\-^&]{0,23}$")


class WatchlistItem(BaseModel):
    ticker: str
    name: str
    sector: str


class Candle(BaseModel):
    time: str  # YYYY-MM-DD
    open: float
    high: float
    low: float
    close: float
    volume: int


class HealthResponse(BaseModel):
    status: Literal["ok"]


TradeCallType = Literal["BUY", "WATCH"]
TradeStatus = Literal["ACTIVE", "WIN", "LOSS", "EXPIRED"]


class PaperTradeCreate(BaseModel):
    ticker: str = Field(min_length=1, max_length=24)
    strategy_name: str = Field(default="Support Bounce", min_length=1, max_length=80)
    call_type: TradeCallType = "BUY"
    entry_price: float = Field(gt=0)
    stop_loss: float = Field(gt=0)
    target_price: float = Field(gt=0)
    created_at: date | None = None
    ai_reason: str = Field(default="", max_length=1000)


class PaperTrade(BaseModel):
    id: int
    ticker: str
    strategy_name: str
    call_type: TradeCallType
    entry_price: float
    stop_loss: float
    target_price: float
    status: TradeStatus
    created_at: str
    closed_at: str | None = None
    pnl_percent: float | None = None
    ai_reason: str


class TradeSummary(BaseModel):
    total_count: int
    active_count: int
    win_count: int
    loss_count: int
    expired_count: int
    win_rate: float | None = None
    avg_return: float | None = None


class TradeListResponse(BaseModel):
    trades: list[PaperTrade]
    summary: TradeSummary


class TradeEvaluateResponse(BaseModel):
    evaluated_count: int
    updated_count: int
    wins: int
    losses: int
    still_active: int
    errors: list[str]
    updated_trades: list[PaperTrade]
    summary: TradeSummary


class StrategyInfo(BaseModel):
    id: str
    name: str
    description: str
    enabled: bool


class ScanRunRequest(BaseModel):
    universe: Literal["nifty200", "watchlist"] = "nifty200"
    strategy_id: str = Field(default="strategy_a", min_length=1, max_length=64)
    max_candidates: int = Field(default=10, ge=1, le=25)


class TechnicalScanRequest(BaseModel):
    universe: Literal["nifty200", "watchlist"] = "nifty200"
    strategy_id: str = Field(default="strategy_a", min_length=1, max_length=64)
    max_candidates: int = Field(default=10, ge=1, le=25)


class ScanAnalyzeRequest(BaseModel):
    run_id: str = Field(min_length=1, max_length=64)
    tickers: list[str] | None = None
    source: Literal["auto", "candidates", "near_misses"] = "auto"


class ExplainCandidateRequest(BaseModel):
    ticker: str = Field(min_length=1, max_length=24)
    strategy_id: str = Field(default="strategy_a", min_length=1, max_length=64)
    strategy_name: str = Field(default="Support Bounce", max_length=80)
    as_of_date: str = Field(default="")
    name: str = Field(default="")
    sector: str = Field(default="")
    call: str | None = None
    close: float = Field(gt=0)
    entry_price: float | None = Field(default=None, gt=0)
    entry_zone: str | None = None
    stop_loss: float = Field(gt=0)
    target_price: float | None = Field(default=None, gt=0)
    upside_pct: float | None = None
    downside_pct: float | None = None
    risk_reward: float | None = None
    rsi_prev: float | None = None
    rsi_curr: float | None = None
    ema50: float | None = None
    ema200: float | None = None
    trend_regime: str | None = None
    volume_ratio: float | None = None
    support_zone: dict[str, Any] | None = None
    resistance_zone: dict[str, Any] | None = None
    distance_from_support_pct: float | None = None
    passed_all: bool | None = None
    failed_rules: list[str] = Field(default_factory=list)
    reason: str = Field(default="")
    news_headlines: list[str] | None = None


class UniverseResponse(BaseModel):
    count: int
    stocks: list[WatchlistItem]


class AIAnalyzeRequest(BaseModel):
    source: Literal["candidates", "near_misses"] = "candidates"
    max_items: int = Field(default=10, ge=1, le=10)


INITIAL_WATCHLIST: list[WatchlistItem] = [
    WatchlistItem(ticker="RELIANCE.NS", name="Reliance Industries", sector="Energy & Retail"),
    WatchlistItem(ticker="TCS.NS", name="Tata Consultancy Services", sector="IT Services"),
    WatchlistItem(ticker="HDFCBANK.NS", name="HDFC Bank", sector="Banking"),
    WatchlistItem(ticker="INFY.NS", name="Infosys", sector="IT Services"),
    WatchlistItem(ticker="TMPV.NS", name="Tata Motors Passenger Vehicles", sector="Automobiles"),
]

DEPRECATED_TICKER_HINTS: dict[str, str] = {
    "TATAMOTORS.NS": (
        "TATAMOTORS.NS was retired on Yahoo Finance after the October 2025 Tata Motors demerger. "
        "Use TMPV.NS (Tata Motors Passenger Vehicles Limited) or "
        "TMCV.NS (Tata Motors Limited / Commercial Vehicles)."
    ),
    "TATAMOTORS.BO": (
        "TATAMOTORS.BO is unavailable on Yahoo Finance after the October 2025 Tata Motors demerger. "
        "Use TMPV.NS or TMCV.NS for NSE daily candles."
    ),
}


def _is_valid_price(value: object) -> bool:
    if value is None:
        return False
    try:
        num = float(value)
    except (TypeError, ValueError):
        return False
    return math.isfinite(num) and num > 0


def _sanitize_volume(value: object) -> int:
    if value is None:
        return 0
    try:
        num = float(value)
    except (TypeError, ValueError):
        return 0
    if not math.isfinite(num) or num < 0:
        return 0
    return int(round(num))


def _format_candles(df: pd.DataFrame) -> list[Candle]:
    if df is None or df.empty:
        return []

    working = df.copy()
    if isinstance(working.columns, pd.MultiIndex):
        working.columns = working.columns.get_level_values(0)

    required_cols = {"Open", "High", "Low", "Close"}
    if not required_cols.issubset(working.columns):
        return []

    working = working.sort_index()

    # Keep last entry if Yahoo Finance emits duplicate trading dates.
    date_strings = [pd.Timestamp(idx).strftime("%Y-%m-%d") for idx in working.index]
    working = working.assign(date_str=date_strings)
    working = working.drop_duplicates(subset=["date_str"], keep="last")
    working = working.sort_values(by="date_str", ascending=True)

    has_volume = "Volume" in working.columns
    volumes = working["Volume"].tolist() if has_volume else [0] * len(working)
    candles: list[Candle] = []

    for date_str, open_val, high_val, low_val, close_val, volume_val in zip(
        working["date_str"].tolist(),
        working["Open"].tolist(),
        working["High"].tolist(),
        working["Low"].tolist(),
        working["Close"].tolist(),
        volumes,
    ):
        if not (
            _is_valid_price(open_val)
            and _is_valid_price(high_val)
            and _is_valid_price(low_val)
            and _is_valid_price(close_val)
        ):
            continue

        o = round(float(open_val), 2)
        h = round(float(high_val), 2)
        l = round(float(low_val), 2)
        c = round(float(close_val), 2)

        # Guard against tiny floating-point rounding drift across OHLC bounds.
        h = max(h, o, c)
        l = min(l, o, c)

        candles.append(
            Candle(
                time=date_str,
                open=o,
                high=h,
                low=l,
                close=c,
                volume=_sanitize_volume(volume_val),
            )
        )

    return candles


@app.get("/api/health", response_model=HealthResponse)
def health_check() -> HealthResponse:
    return HealthResponse(status="ok")


@app.get("/api/watchlist", response_model=list[WatchlistItem])
def get_watchlist() -> list[WatchlistItem]:
    """Return the initial 5-stock NSE watchlist."""
    return INITIAL_WATCHLIST


@app.get("/api/candles/{ticker}", response_model=list[Candle])
def get_candles(
    ticker: str,
    period: str = Query(default="1y", description="Yahoo Finance lookback period (e.g. 3mo, 6mo, 1y, 2y)"),
) -> list[Candle]:
    """Fetch daily OHLCV candles formatted for TradingView Lightweight Charts v5."""
    clean_ticker = _validate_and_normalize_ticker(ticker)

    clean_period = period.strip().lower()
    if clean_period not in ALLOWED_PERIODS:
        allowed = ", ".join(sorted(ALLOWED_PERIODS))
        raise HTTPException(
            status_code=400,
            detail=f"Invalid period '{period}'. Allowed values: {allowed}.",
        )

    try:
        history_df = yf.Ticker(clean_ticker).history(period=clean_period, interval="1d")
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to fetch market data for {clean_ticker}: {exc}",
        ) from exc

    candles = _format_candles(history_df)
    if not candles:
        hint = DEPRECATED_TICKER_HINTS.get(clean_ticker)
        raise HTTPException(
            status_code=404,
            detail=hint
            or (
                f"No daily candle data found for '{clean_ticker}' (period={clean_period}). "
                "The ticker may be invalid, delisted, or temporarily unavailable on Yahoo Finance."
            ),
        )

    return candles


def _validate_and_normalize_ticker(ticker: str) -> str:
    clean = ticker.strip().upper()
    if not TICKER_PATTERN.match(clean):
        raise HTTPException(status_code=400, detail=f"Invalid ticker symbol: '{ticker}'.")
    return clean


def _evaluate_trade_against_candles(
    trade: dict, candles: list[Candle]
) -> tuple[str, str, float] | None:
    """Return (status, closed_at, pnl_percent) for the first post-entry candle hitting SL or target.

    Evaluates strictly after created_at so entry-day intraday swings cannot trigger look-ahead exits.
    Conservative ordering: if both Low <= stop_loss and High >= target_price on the same day, mark LOSS.
    """
    entry_date = str(trade["created_at"])
    entry_price = float(trade["entry_price"])
    stop_loss = float(trade["stop_loss"])
    target_price = float(trade["target_price"])

    for candle in candles:
        if candle.time <= entry_date:
            continue
        if candle.low <= stop_loss:
            pnl = round(((stop_loss - entry_price) / entry_price) * 100, 2)
            return ("LOSS", candle.time, pnl)
        if candle.high >= target_price:
            pnl = round(((target_price - entry_price) / entry_price) * 100, 2)
            return ("WIN", candle.time, pnl)

    return None


@app.post("/api/trades", response_model=PaperTrade, status_code=201)
def create_trade(payload: PaperTradeCreate) -> PaperTrade:
    """Log a new paper trade in SQLite."""
    clean_ticker = _validate_and_normalize_ticker(payload.ticker)
    strategy = payload.strategy_name.strip()
    if not strategy:
        raise HTTPException(status_code=400, detail="strategy_name cannot be empty.")

    entry = payload.entry_price
    sl = payload.stop_loss
    target = payload.target_price
    if not (math.isfinite(entry) and math.isfinite(sl) and math.isfinite(target)):
        raise HTTPException(status_code=400, detail="Prices must be finite numbers.")

    entry = round(entry, 2)
    sl = round(sl, 2)
    target = round(target, 2)
    if not (sl < entry < target):
        raise HTTPException(
            status_code=400,
            detail="Invalid price levels: stop_loss must be below entry_price, and target_price must be above entry_price.",
        )

    created_at_str = (payload.created_at or datetime.now(IST).date()).isoformat()
    created = database.insert_trade(
        ticker=clean_ticker,
        strategy_name=strategy,
        call_type=payload.call_type,
        entry_price=entry,
        stop_loss=sl,
        target_price=target,
        created_at=created_at_str,
        ai_reason=payload.ai_reason.strip(),
    )
    return PaperTrade(**created)


@app.get("/api/trades", response_model=TradeListResponse)
def get_trades() -> TradeListResponse:
    """List all paper trades with summary statistics."""
    rows = database.list_trades()
    summary = database.compute_summary(rows)
    return TradeListResponse(
        trades=[PaperTrade(**row) for row in rows],
        summary=TradeSummary(**summary),
    )


@app.post("/api/trades/evaluate", response_model=TradeEvaluateResponse)
def evaluate_trades() -> TradeEvaluateResponse:
    """Evaluate all ACTIVE paper trades against daily OHLC candles via yfinance."""
    active_trades = database.list_active_trades()
    if not active_trades:
        all_trades = database.list_trades()
        return TradeEvaluateResponse(
            evaluated_count=0,
            updated_count=0,
            wins=0,
            losses=0,
            still_active=0,
            errors=[],
            updated_trades=[],
            summary=TradeSummary(**database.compute_summary(all_trades)),
        )

    trades_by_ticker: dict[str, list[dict]] = {}
    for trade in active_trades:
        trades_by_ticker.setdefault(trade["ticker"], []).append(trade)

    updated_trades: list[PaperTrade] = []
    errors: list[str] = []
    wins = 0
    losses = 0

    today_ist = datetime.now(IST).date().isoformat()
    for ticker, ticker_trades in trades_by_ticker.items():
        earliest_date = min(str(t["created_at"]) for t in ticker_trades)
        if earliest_date >= today_ist and ticker not in DEPRECATED_TICKER_HINTS:
            continue
        try:
            history_df = yf.Ticker(ticker).history(start=earliest_date, interval="1d")
        except Exception as exc:
            errors.append(f"{ticker}: failed to fetch market data ({exc}).")
            continue

        candles = _format_candles(history_df)
        if not candles:
            hint = DEPRECATED_TICKER_HINTS.get(ticker)
            errors.append(
                f"{ticker}: {hint}"
                if hint
                else f"{ticker}: no daily candle data returned since {earliest_date}."
            )
            continue

        for trade in ticker_trades:
            outcome = _evaluate_trade_against_candles(trade, candles)
            if outcome is None:
                continue
            status, closed_at, pnl_percent = outcome
            updated = database.close_trade(
                trade_id=int(trade["id"]),
                status=status,
                closed_at=closed_at,
                pnl_percent=pnl_percent,
            )
            if updated is not None:
                updated_trades.append(PaperTrade(**updated))
                if status == "WIN":
                    wins += 1
                elif status == "LOSS":
                    losses += 1

    all_trades = database.list_trades()
    summary = database.compute_summary(all_trades)
    return TradeEvaluateResponse(
        evaluated_count=len(active_trades),
        updated_count=len(updated_trades),
        wins=wins,
        losses=losses,
        still_active=summary["active_count"],
        errors=errors,
        updated_trades=updated_trades,
        summary=TradeSummary(**summary),
    )


@app.delete("/api/trades/{trade_id}", status_code=204)
def remove_trade(trade_id: int) -> None:
    """Delete a paper trade by ID."""
    if trade_id <= 0:
        raise HTTPException(status_code=400, detail="Invalid trade ID.")
    deleted = database.delete_trade(trade_id)
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Paper trade #{trade_id} not found.")


def _resolve_universe_stocks(universe: str) -> list[scanner.UniverseStock]:
    if universe == "watchlist":
        return [
            scanner.UniverseStock(ticker=item.ticker, name=item.name, sector=item.sector)
            for item in INITIAL_WATCHLIST
        ]
    try:
        return scanner.load_nifty200_universe()
    except FileNotFoundError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


def _execute_technical_scan(
    *,
    universe: str,
    strategy_id: str,
    max_candidates: int,
) -> dict[str, Any]:
    stocks = _resolve_universe_stocks(universe)
    try:
        result = scanner.run_strategy_scan(
            strategy_id,
            stocks,
            universe_name=universe,
            max_candidates=max_candidates,
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    run_id = f"run_{uuid.uuid4().hex[:12]}"
    resolved_strategy_id = str(result.get("strategy_id") or strategy_id)
    resolved_strategy_name = str(result.get("strategy_name") or "Strategy A — Support Bounce")

    result["run_id"] = run_id
    result["strategy_id"] = resolved_strategy_id
    result["stage"] = "technical_done"

    payload_json = json.dumps(result)
    database.save_scan_run(
        run_id=run_id,
        strategy_id=resolved_strategy_id,
        strategy_name=resolved_strategy_name,
        universe=universe,
        stage="technical_done",
        scanned_at=result["scanned_at"],
        payload_json=payload_json,
    )
    database.save_latest_scan(
        result["scanned_at"],
        payload_json,
        run_id=run_id,
        strategy_id=resolved_strategy_id,
        stage="technical_done",
    )
    return result


def _persist_ai_result(
    result: dict[str, Any],
    *,
    run_id: str | None,
    strategy_id: str,
) -> dict[str, Any]:
    persisted_signals = database.save_signals_batch(
        result.get("signals") or [],
        run_id=run_id,
        analyzed_at=result["analyzed_at"],
        model=result["model"],
        strategy_id=strategy_id,
    )
    result["signals"] = persisted_signals
    result["count"] = len(persisted_signals)
    if run_id:
        result["run_id"] = run_id
    result["strategy_id"] = strategy_id
    result["stage"] = "complete"

    payload_json = json.dumps(result)
    database.save_latest_ai_signals(result["analyzed_at"], payload_json)
    if run_id:
        database.mark_scan_run_complete(
            run_id=run_id,
            completed_at=result["analyzed_at"],
            ai_payload_json=payload_json,
        )
    return result


def _handle_ai_exception(exc: Exception) -> HTTPException:
    if isinstance(exc, PermissionError):
        return HTTPException(status_code=503, detail=str(exc))
    if isinstance(exc, RuntimeError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    return HTTPException(status_code=502, detail=f"Gemini API request failed: {exc}")


@app.get("/api/strategies", response_model=list[StrategyInfo])
def get_strategies() -> list[StrategyInfo]:
    """Return the registered scanning strategies for the Strategy selector dropdown."""
    return [StrategyInfo(**item) for item in scanner.list_strategies()]


@app.get("/api/scanner/universe", response_model=UniverseResponse)
def get_scanner_universe() -> UniverseResponse:
    """Return the loaded Nifty 200 CSV constituent list."""
    try:
        stocks = scanner.load_nifty200_universe()
    except FileNotFoundError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return UniverseResponse(
        count=len(stocks),
        stocks=[WatchlistItem(ticker=s.ticker, name=s.name, sector=s.sector) for s in stocks],
    )


@app.get("/api/scanner/results")
def get_scanner_results() -> dict[str, Any]:
    """Return the latest persisted scan result, if available."""
    raw = database.load_latest_scan()
    if raw is None:
        return {"has_scan": False, "result": None}
    return {"has_scan": True, "result": json.loads(raw)}


@app.post("/api/scan/technical")
def run_technical_scan(payload: TechnicalScanRequest | None = None) -> dict[str, Any]:
    """Stage 1: Run deterministic Python technical scan and persist as stage='technical_done'."""
    req = payload or TechnicalScanRequest()
    return _execute_technical_scan(
        universe=req.universe,
        strategy_id=req.strategy_id,
        max_candidates=req.max_candidates,
    )


@app.post("/api/scan/analyze")
def analyze_scan_run(payload: ScanAnalyzeRequest) -> dict[str, Any]:
    """Stage 2: Run Gemini structured-output analyst on selected Stage 1 candidates for a run_id."""
    run = database.load_scan_run(payload.run_id)
    if run is None or not isinstance(run.get("payload"), dict):
        raise HTTPException(status_code=404, detail=f"Scan run '{payload.run_id}' not found.")

    scan_data: dict[str, Any] = run["payload"]
    candidates_list: list[dict[str, Any]] = list(scan_data.get("candidates") or [])
    near_misses_list: list[dict[str, Any]] = list(scan_data.get("near_misses") or [])

    cand_map = {str(c["ticker"]).strip().upper(): c for c in candidates_list if c.get("ticker")}
    near_map = {str(c["ticker"]).strip().upper(): c for c in near_misses_list if c.get("ticker")}

    selected: list[dict[str, Any]] = []
    effective_source = "candidates"

    if payload.tickers is not None:
        if len(payload.tickers) == 0:
            raise HTTPException(status_code=400, detail="Select at least one stock to analyze.")
        seen: set[str] = set()
        used_near_miss = False
        for raw_ticker in payload.tickers:
            ticker = raw_ticker.strip().upper()
            if not ticker or ticker in seen:
                continue
            seen.add(ticker)
            if ticker in cand_map:
                selected.append(cand_map[ticker])
            elif ticker in near_map:
                selected.append(near_map[ticker])
                used_near_miss = True
        if not selected:
            raise HTTPException(
                status_code=400,
                detail="None of the selected tickers were found in this scan run.",
            )
        effective_source = "near_misses" if used_near_miss else "candidates"
    else:
        if payload.source == "near_misses":
            selected = near_misses_list
            effective_source = "near_misses"
        elif payload.source == "candidates":
            selected = candidates_list
            effective_source = "candidates"
        else:
            if candidates_list:
                selected = candidates_list
                effective_source = "candidates"
            else:
                selected = near_misses_list
                effective_source = "near_misses"

        if not selected:
            raise HTTPException(
                status_code=400,
                detail="This scan run has 0 candidates available for AI analysis.",
            )

    strategy_id = str(run.get("strategy_id") or scan_data.get("strategy_id") or "strategy_a")
    try:
        result = ai_analyst.analyze_candidates(
            selected,
            source=effective_source,
            strategy_id=strategy_id,
        )
    except Exception as exc:
        raise _handle_ai_exception(exc) from exc

    return _persist_ai_result(result, run_id=payload.run_id, strategy_id=strategy_id)


@app.post("/api/scanner/run")
def run_strategy_a_scan(payload: ScanRunRequest | None = None) -> dict[str, Any]:
    """Backward-compatible scan trigger accepting optional strategy_id."""
    req = payload or ScanRunRequest()
    return _execute_technical_scan(
        universe=req.universe,
        strategy_id=req.strategy_id,
        max_candidates=req.max_candidates,
    )


@app.get("/api/ai/status")
def get_ai_analyst_status() -> dict[str, Any]:
    """Return whether GEMINI_API_KEY is configured and which Gemini model is active (never exposes the key)."""
    return ai_analyst.get_ai_status()


@app.get("/api/ai/signals")
def get_ai_signals() -> dict[str, Any]:
    """Return the latest persisted Daily AI Signals result hydrated with SQLite IDs and explanations."""
    raw = database.load_latest_ai_signals()
    if raw is None:
        return {"has_signals": False, "result": None}
    return {"has_signals": True, "result": json.loads(raw)}


@app.post("/api/ai/analyze")
def run_ai_analyst(payload: AIAnalyzeRequest | None = None) -> dict[str, Any]:
    """Backward-compatible Stage 2 analyst reading from the latest cached scan."""
    req = payload or AIAnalyzeRequest()

    raw_scan = database.load_latest_scan()
    if raw_scan is None:
        raise HTTPException(
            status_code=400,
            detail="No scan found yet. Run a scan in the Scanner tab first.",
        )

    scan_data = json.loads(raw_scan)
    pool = scan_data.get(req.source) or []
    if not pool:
        label = "qualified candidates" if req.source == "candidates" else "near-miss setups"
        raise HTTPException(
            status_code=400,
            detail=f"The latest scan has 0 {label}. Run a scan or switch the AI source selector.",
        )

    selected = pool[: req.max_items]
    strategy_id = str(scan_data.get("strategy_id") or "strategy_a")
    run_id = scan_data.get("run_id")

    try:
        result = ai_analyst.analyze_candidates(
            selected,
            source=req.source,
            strategy_id=strategy_id,
        )
    except Exception as exc:
        raise _handle_ai_exception(exc) from exc

    return _persist_ai_result(result, run_id=run_id, strategy_id=strategy_id)


@app.post("/api/signals/{signal_id}/explain")
def explain_signal(signal_id: int) -> dict[str, Any]:
    """Return cached swing_explanation for a signal, generating and persisting it once if missing."""
    if signal_id <= 0:
        raise HTTPException(status_code=400, detail="Invalid signal ID.")

    row = database.get_signal_by_id(signal_id)
    if row is None:
        raise HTTPException(status_code=404, detail=f"Signal #{signal_id} not found.")

    existing = row.get("swing_explanation")
    if isinstance(existing, dict) and existing.get("call_reason"):
        return {
            "signal_id": signal_id,
            "ticker": row["ticker"],
            "swing_explanation": existing,
            "cached": True,
            "model": row.get("model") or "",
            "warnings": [],
        }

    entry_price = float(row["entry_price"])
    stop_loss = float(row["stop_loss"])
    target = float(row["target"])
    upside_pct = round(((target - entry_price) / entry_price) * 100.0, 2) if entry_price > 0 else None
    downside_pct = round(((stop_loss - entry_price) / entry_price) * 100.0, 2) if entry_price > 0 else None

    setup_payload = {
        "ticker": row["ticker"],
        "company": row.get("name") or row["ticker"],
        "sector": row.get("sector") or "",
        "strategy_name": row.get("strategy_name") or "Support Bounce",
        "as_of_date": row.get("as_of_date") or "",
        "call": row["call"],
        "entry_zone": row["entry_zone"],
        "entry_price": entry_price,
        "current_price": row.get("current_price"),
        "stop_loss": stop_loss,
        "target": target,
        "upside_pct": upside_pct,
        "downside_pct": downside_pct,
        "risk_reward": row.get("risk_reward"),
        "confidence": row.get("confidence"),
        "existing_reason": row.get("reason") or "",
        "volume_ratio_vs_20d_avg": row.get("volume_ratio"),
        "rsi_14_curr": row.get("rsi_curr"),
        "metrics": row.get("metrics") or {},
        "recent_news_headlines": row.get("news_headlines") or [],
    }

    try:
        generated = ai_analyst.explain_setup(setup_payload)
    except Exception as exc:
        raise _handle_ai_exception(exc) from exc

    database.update_signal_explanation(
        signal_id=signal_id,
        swing_explanation=generated["swing_explanation"],
        model=generated["model"],
    )
    return {
        "signal_id": signal_id,
        "ticker": row["ticker"],
        "swing_explanation": generated["swing_explanation"],
        "cached": False,
        "model": generated["model"],
        "warnings": generated.get("warnings") or [],
    }


@app.post("/api/explain")
def explain_stage1_candidate(payload: ExplainCandidateRequest) -> dict[str, Any]:
    """Generate and cache a 5-point swing explanation for a Stage 1 candidate."""
    ticker = _validate_and_normalize_ticker(payload.ticker)
    entry_price = round(float(payload.entry_price or payload.close), 2)
    stop_loss = round(float(payload.stop_loss), 2)
    target_price = round(float(payload.target_price), 2) if payload.target_price is not None else None
    as_of_date = payload.as_of_date.strip()
    strategy_id = payload.strategy_id.strip().lower() or "strategy_a"

    cache_key = (
        f"{strategy_id}:{ticker}:{as_of_date}:"
        f"{entry_price:.2f}:{stop_loss:.2f}:{(target_price or 0.0):.2f}"
    )
    cached = database.get_candidate_explanation(cache_key)
    if cached is not None:
        return {
            "ticker": ticker,
            "swing_explanation": cached["swing_explanation"],
            "cached": True,
            "model": cached["model"],
            "warnings": [],
        }

    headlines = (
        payload.news_headlines
        if payload.news_headlines is not None
        else ai_analyst.fetch_recent_headlines(ticker)
    )
    upside_pct = payload.upside_pct
    if upside_pct is None and target_price is not None and entry_price > 0:
        upside_pct = round(((target_price - entry_price) / entry_price) * 100.0, 2)
    downside_pct = payload.downside_pct
    if downside_pct is None and entry_price > 0:
        downside_pct = round(((stop_loss - entry_price) / entry_price) * 100.0, 2)

    setup_payload = {
        "ticker": ticker,
        "company": payload.name or ticker,
        "sector": payload.sector,
        "strategy_name": payload.strategy_name,
        "as_of_date": as_of_date,
        "call": payload.call or ("CANDIDATE (PASSED ALL RULES)" if payload.passed_all else "NEAR-MISS CANDIDATE"),
        "entry_zone": payload.entry_zone or f"{entry_price:.2f}",
        "entry_price": entry_price,
        "current_price": round(float(payload.close), 2),
        "stop_loss": stop_loss,
        "target": target_price,
        "upside_pct": upside_pct,
        "downside_pct": downside_pct,
        "risk_reward": payload.risk_reward,
        "rsi_14_prev": payload.rsi_prev,
        "rsi_14_curr": payload.rsi_curr,
        "ema_50": payload.ema50,
        "ema_200": payload.ema200,
        "trend_regime": payload.trend_regime,
        "volume_ratio_vs_20d_avg": payload.volume_ratio,
        "support_zone": payload.support_zone,
        "resistance_zone": payload.resistance_zone,
        "distance_from_support_pct": payload.distance_from_support_pct,
        "passed_all_rules": payload.passed_all,
        "failed_rules": payload.failed_rules,
        "existing_reason": payload.reason,
        "recent_news_headlines": headlines,
    }

    try:
        generated = ai_analyst.explain_setup(setup_payload)
    except Exception as exc:
        raise _handle_ai_exception(exc) from exc

    database.save_candidate_explanation(
        cache_key=cache_key,
        ticker=ticker,
        as_of_date=as_of_date,
        strategy_id=strategy_id,
        swing_explanation=generated["swing_explanation"],
        model=generated["model"],
        created_at=datetime.now(IST).isoformat(timespec="seconds"),
    )
    return {
        "ticker": ticker,
        "swing_explanation": generated["swing_explanation"],
        "cached": False,
        "model": generated["model"],
        "warnings": generated.get("warnings") or [],
    }
