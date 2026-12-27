from __future__ import annotations

import csv
import math
import threading
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import yfinance as yf
from scipy.signal import find_peaks

IST = timezone(timedelta(hours=5, minutes=30))
NIFTY200_CSV_PATH = Path(__file__).resolve().parent / "nifty200.csv"

# Strategy A — Support Bounce parameters (aligned with BRD Section 4 Phase 3)
PEAK_DISTANCE = 5
PEAK_PROMINENCE_LOG = 0.02  # ~2.0% swing prominence on log prices (scale-invariant)
ZONE_CLUSTER_TOL = 0.018  # 1.8% cluster width (within 1.5%–2.0%)
ZONE_LOOKBACK_BARS = 252  # ~1 trading year for historical S/R zones
MIN_HISTORY_BARS = 210  # Ensure EMA(200) is warmed up

SIDEWAYS_EMA_BAND = 0.03  # Close within ±3% of EMA(200)
SIDEWAYS_EMA_SPREAD = 0.04  # |EMA(50) - EMA(200)| / EMA(200) <= 4%

SUPPORT_DIST_MIN_PCT = 1.0  # 1% above multi-touch support zone
SUPPORT_DIST_MAX_PCT = 3.0  # 3% above multi-touch support zone
MIN_SUPPORT_TOUCHES = 2

RSI_PERIOD = 14
RSI_PREV_MIN = 35.0
RSI_PREV_MAX = 50.0
RSI_CURR_MAX = 58.0

VOL_LOOKBACK = 20
VOL_MIN_RATIO = 1.2

STOP_LOSS_BUFFER_PCT = 0.025  # 2.5% below support zone low (within 2%–3%)
RESISTANCE_FRONT_RUN_PCT = 0.005  # 0.5% just below resistance center
TARGET_UPSIDE_MIN_PCT = 7.0
TARGET_UPSIDE_MAX_PCT = 15.0
MIN_RISK_REWARD = 2.0

DOWNLOAD_CHUNK_SIZE = 40

_scan_lock = threading.Lock()


@dataclass
class UniverseStock:
    ticker: str
    name: str
    sector: str


@dataclass
class PriceZone:
    kind: str  # "support" | "resistance"
    low: float
    high: float
    center: float
    touches: int


@dataclass
class RuleCheck:
    trend: bool
    location: bool
    confirmation: bool
    green_candle: bool
    rsi_curl: bool
    volume_ok: bool
    rr_gate: bool


@dataclass
class ScanCandidate:
    ticker: str
    name: str
    sector: str
    strategy_name: str
    as_of_date: str
    close: float
    open: float
    ema50: float
    ema200: float
    trend_regime: str  # "above_ema200" | "sideways_range" | "below_ema200"
    rsi_prev: float
    rsi_curr: float
    volume: int
    volume_avg20: int
    volume_ratio: float
    support_zone: dict[str, Any] | None
    resistance_zone: dict[str, Any] | None
    distance_from_support_pct: float | None
    entry_price: float
    stop_loss: float
    target_price: float | None
    upside_pct: float | None
    downside_pct: float | None
    risk_reward: float | None
    score: float
    passed_all: bool
    rules: dict[str, bool]
    failed_rules: list[str]
    reason: str


def load_nifty200_universe(csv_path: Path = NIFTY200_CSV_PATH) -> list[UniverseStock]:
    if not csv_path.exists():
        raise FileNotFoundError(f"Nifty 200 CSV not found at {csv_path}")

    stocks: list[UniverseStock] = []
    seen: set[str] = set()
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        for row in reader:
            ticker = (row.get("ticker") or "").strip().upper()
            if not ticker or ticker in seen:
                continue
            seen.add(ticker)
            stocks.append(
                UniverseStock(
                    ticker=ticker,
                    name=(row.get("name") or ticker).strip(),
                    sector=(row.get("sector") or "Unknown").strip(),
                )
            )
    return stocks


def _clean_ohlcv_df(df: pd.DataFrame | None) -> pd.DataFrame | None:
    if df is None or df.empty:
        return None
    working = df.copy()
    if isinstance(working.columns, pd.MultiIndex):
        working.columns = working.columns.get_level_values(0)

    required = ["Open", "High", "Low", "Close", "Volume"]
    if not all(col in working.columns for col in required):
        return None

    working = working[required].copy()
    for col in required:
        working[col] = pd.to_numeric(working[col], errors="coerce")

    working = working.dropna(subset=["Open", "High", "Low", "Close"])
    working = working[(working["Open"] > 0) & (working["High"] > 0) & (working["Low"] > 0) & (working["Close"] > 0)]
    working["Volume"] = working["Volume"].fillna(0).clip(lower=0)
    working = working.sort_index()

    date_strs = [pd.Timestamp(idx).strftime("%Y-%m-%d") for idx in working.index]
    working = working.assign(date_str=date_strs)
    working = working.drop_duplicates(subset=["date_str"], keep="last")
    working = working.sort_values(by="date_str", ascending=True)
    return working if len(working) >= MIN_HISTORY_BARS else None


def compute_wilder_rsi(closes: pd.Series, period: int = RSI_PERIOD) -> pd.Series:
    delta = closes.diff()
    gains = delta.clip(lower=0.0)
    losses = (-delta).clip(lower=0.0)
    avg_gain = gains.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    avg_loss = losses.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()

    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    # Handle zero-loss (RSI=100) and flat (RSI=50) edge cases cleanly.
    rsi = rsi.where(avg_loss > 0, np.where(avg_gain > 0, 100.0, 50.0))
    return rsi


def cluster_price_levels(
    prices: list[float], kind: str, tolerance: float = ZONE_CLUSTER_TOL
) -> list[PriceZone]:
    if not prices:
        return []
    sorted_prices = sorted(float(p) for p in prices if math.isfinite(p) and p > 0)
    if not sorted_prices:
        return []

    clusters: list[list[float]] = [[sorted_prices[0]]]
    for price in sorted_prices[1:]:
        mean_val = float(np.mean(clusters[-1]))
        if abs(price - mean_val) / mean_val <= tolerance:
            clusters[-1].append(price)
        else:
            clusters.append([price])

    return [
        PriceZone(
            kind=kind,
            low=round(min(group), 2),
            high=round(max(group), 2),
            center=round(float(np.mean(group)), 2),
            touches=len(group),
        )
        for group in clusters
    ]


def detect_sr_zones(
    highs: np.ndarray,
    lows: np.ndarray,
    lookback: int = ZONE_LOOKBACK_BARS,
) -> tuple[list[PriceZone], list[PriceZone]]:
    """Detect historical Support and Resistance zones using scipy.signal.find_peaks.

    Excludes the latest bar so historical zones are never formed by the signal candle itself.
    """
    hist_highs = highs[:-1]
    hist_lows = lows[:-1]
    if len(hist_highs) > lookback:
        hist_highs = hist_highs[-lookback:]
        hist_lows = hist_lows[-lookback:]

    if len(hist_highs) < PEAK_DISTANCE * 3:
        return ([], [])

    low_peaks, _ = find_peaks(
        -np.log(hist_lows),
        distance=PEAK_DISTANCE,
        prominence=PEAK_PROMINENCE_LOG,
    )
    high_peaks, _ = find_peaks(
        np.log(hist_highs),
        distance=PEAK_DISTANCE,
        prominence=PEAK_PROMINENCE_LOG,
    )

    support_prices = [float(hist_lows[i]) for i in low_peaks]
    resistance_prices = [float(hist_highs[i]) for i in high_peaks]

    return (
        cluster_price_levels(support_prices, kind="support"),
        cluster_price_levels(resistance_prices, kind="resistance"),
    )


def _pick_support_zone(
    close: float, support_zones: list[PriceZone]
) -> tuple[PriceZone | None, float | None, bool]:
    multi_touch = [z for z in support_zones if z.touches >= MIN_SUPPORT_TOUCHES and z.center <= close]
    if not multi_touch:
        return (None, None, False)

    # Prefer zones in the exact 1%–3% band; break ties by touch count, then proximity.
    in_band: list[tuple[PriceZone, float]] = []
    out_band: list[tuple[PriceZone, float]] = []
    for zone in multi_touch:
        dist_pct = ((close - zone.center) / zone.center) * 100.0
        if SUPPORT_DIST_MIN_PCT <= dist_pct <= SUPPORT_DIST_MAX_PCT:
            in_band.append((zone, dist_pct))
        else:
            out_band.append((zone, dist_pct))

    if in_band:
        chosen, dist = max(in_band, key=lambda pair: (pair[0].touches, -pair[1]))
        return (chosen, round(dist, 2), True)

    chosen, dist = min(out_band, key=lambda pair: pair[1])
    return (chosen, round(dist, 2), False)


def _pick_resistance_and_target(
    close: float,
    stop_loss: float,
    resistance_zones: list[PriceZone],
) -> tuple[PriceZone | None, float | None, float | None, float | None, bool]:
    """Select the next Resistance zone above price yielding 7%–15% upside and R:R >= 2.0."""
    risk = close - stop_loss
    if risk <= 0:
        return (None, None, None, None, False)

    candidates_above = [z for z in resistance_zones if z.center * (1.0 - RESISTANCE_FRONT_RUN_PCT) > close]
    candidates_above.sort(key=lambda z: z.center)

    # First pass: strictly inside 7%–15% upside and R:R >= 2.0 (prefer multi-touch resistance).
    valid_multi: list[tuple[PriceZone, float, float, float]] = []
    valid_single: list[tuple[PriceZone, float, float, float]] = []
    for zone in candidates_above:
        target = round(zone.center * (1.0 - RESISTANCE_FRONT_RUN_PCT), 2)
        upside_pct = ((target - close) / close) * 100.0
        rr = (target - close) / risk
        if TARGET_UPSIDE_MIN_PCT <= upside_pct <= TARGET_UPSIDE_MAX_PCT and rr >= MIN_RISK_REWARD:
            if zone.touches >= 2:
                valid_multi.append((zone, target, upside_pct, rr))
            else:
                valid_single.append((zone, target, upside_pct, rr))

    if valid_multi:
        zone, target, upside, rr = valid_multi[0]
        return (zone, target, round(upside, 2), round(rr, 2), True)
    if valid_single:
        zone, target, upside, rr = valid_single[0]
        return (zone, target, round(upside, 2), round(rr, 2), True)

    # Fallback (for diagnostics / near-misses): nearest resistance with at least 4% upside if available.
    fallback = next(
        (z for z in candidates_above if ((z.center * (1.0 - RESISTANCE_FRONT_RUN_PCT) - close) / close) * 100.0 >= 4.0),
        candidates_above[0] if candidates_above else None,
    )
    if fallback is None:
        return (None, None, None, None, False)

    target = round(fallback.center * (1.0 - RESISTANCE_FRONT_RUN_PCT), 2)
    upside_pct = ((target - close) / close) * 100.0
    rr = (target - close) / risk
    return (fallback, target, round(upside_pct, 2), round(rr, 2), False)


def _compute_score(
    *,
    trend_regime: str,
    support_touches: int,
    volume_ratio: float,
    risk_reward: float | None,
    passed_count: int,
) -> float:
    score = passed_count * 12.0
    if trend_regime == "above_ema200":
        score += 8.0
    elif trend_regime == "sideways_range":
        score += 4.0
    score += min(support_touches, 5) * 3.0
    score += min(max(volume_ratio - 1.0, 0.0), 2.5) * 4.0
    if risk_reward is not None and risk_reward > 0:
        score += min(risk_reward, 4.5) * 3.5
    return round(min(score, 100.0), 1)


def analyze_dataframe(
    ticker: str,
    name: str,
    sector: str,
    raw_df: pd.DataFrame | None,
) -> ScanCandidate | None:
    df = _clean_ohlcv_df(raw_df)
    if df is None:
        return None

    closes = df["Close"]
    ema200_series = closes.ewm(span=200, adjust=False).mean()
    ema50_series = closes.ewm(span=50, adjust=False).mean()
    rsi_series = compute_wilder_rsi(closes, RSI_PERIOD)

    latest_date = str(df["date_str"].iloc[-1])
    close = float(closes.iloc[-1])
    open_price = float(df["Open"].iloc[-1])
    volume_curr = int(round(float(df["Volume"].iloc[-1])))
    vol_avg20_val = float(df["Volume"].iloc[-(VOL_LOOKBACK + 1) : -1].mean())
    ema200 = float(ema200_series.iloc[-1])
    ema50 = float(ema50_series.iloc[-1])
    rsi_prev = float(rsi_series.iloc[-2])
    rsi_curr = float(rsi_series.iloc[-1])

    if not all(math.isfinite(x) for x in (close, open_price, ema200, ema50, rsi_prev, rsi_curr)):
        return None
    if vol_avg20_val <= 0 or not math.isfinite(vol_avg20_val):
        volume_ratio = 0.0
        vol_avg20 = 0
    else:
        vol_avg20 = int(round(vol_avg20_val))
        volume_ratio = round(volume_curr / vol_avg20_val, 2)

    # Rule 1: Historical Support / Resistance zones via scipy.signal.find_peaks
    support_zones, resistance_zones = detect_sr_zones(
        highs=df["High"].to_numpy(dtype=float),
        lows=df["Low"].to_numpy(dtype=float),
    )

    # Rule 2: Trend filter (above 200-EMA OR defined sideways range)
    ema_spread_pct = abs(ema50 - ema200) / ema200 if ema200 > 0 else 1.0
    if close > ema200:
        trend_regime = "above_ema200"
        trend_ok = True
    elif abs(close - ema200) / ema200 <= SIDEWAYS_EMA_BAND and ema_spread_pct <= SIDEWAYS_EMA_SPREAD:
        trend_regime = "sideways_range"
        trend_ok = True
    else:
        trend_regime = "below_ema200"
        trend_ok = False

    # Rule 3: Location filter (1%–3% above multi-touch support zone)
    support_zone, dist_pct, location_ok = _pick_support_zone(close, support_zones)

    # Rule 4: Confirmation (green candle + RSI curling up from 35–50 + Vol >= 1.2x)
    green_candle = close > open_price
    rsi_curl = (
        rsi_curr > rsi_prev
        and RSI_PREV_MIN <= rsi_prev <= RSI_PREV_MAX
        and rsi_curr <= RSI_CURR_MAX
    )
    volume_ok = volume_ratio >= VOL_MIN_RATIO
    confirmation_ok = green_candle and rsi_curl and volume_ok

    # Rule 5: Risk-to-Reward gate (SL 2.5% below support low, Target just below resistance, 7–15% upside, R:R >= 2.0)
    if support_zone is not None:
        stop_loss = round(support_zone.low * (1.0 - STOP_LOSS_BUFFER_PCT), 2)
    else:
        stop_loss = round(close * 0.96, 2)

    downside_pct = round(((stop_loss - close) / close) * 100.0, 2)
    resistance_zone, target_price, upside_pct, risk_reward, rr_ok = _pick_resistance_and_target(
        close=close,
        stop_loss=stop_loss,
        resistance_zones=resistance_zones,
    )

    rules = RuleCheck(
        trend=trend_ok,
        location=location_ok,
        confirmation=confirmation_ok,
        green_candle=green_candle,
        rsi_curl=rsi_curl,
        volume_ok=volume_ok,
        rr_gate=rr_ok,
    )

    failed_rules: list[str] = []
    if not trend_ok:
        failed_rules.append("Trend (below 200-EMA)")
    if not location_ok:
        if support_zone is None:
            failed_rules.append("Location (no multi-touch support)")
        else:
            failed_rules.append(f"Location ({dist_pct:.2f}% from support, need 1%–3%)")
    if not green_candle:
        failed_rules.append("Red daily candle")
    if not rsi_curl:
        failed_rules.append(f"RSI(14) {rsi_prev:.1f}→{rsi_curr:.1f} (need curl from 35–50)")
    if not volume_ok:
        failed_rules.append(f"Volume {volume_ratio:.2f}x (need ≥1.2x)")
    if not rr_ok:
        if target_price is None or upside_pct is None or risk_reward is None:
            failed_rules.append("R:R gate (no overhead resistance)")
        else:
            failed_rules.append(f"R:R {risk_reward:.2f}x / +{upside_pct:.1f}% (need 7–15%, ≥2.0x)")

    top_flags = [trend_ok, location_ok, confirmation_ok, rr_ok]
    passed_count = sum(1 for flag in top_flags if flag)
    passed_all = all(top_flags)

    support_touches = support_zone.touches if support_zone else 0
    score = _compute_score(
        trend_regime=trend_regime,
        support_touches=support_touches,
        volume_ratio=volume_ratio,
        risk_reward=risk_reward,
        passed_count=passed_count,
    )

    if support_zone and target_price and upside_pct is not None and risk_reward is not None:
        trend_label = "above 200-EMA" if trend_regime == "above_ema200" else "sideways near 200-EMA"
        reason = (
            f"{trend_label}; {dist_pct:.1f}% above {support_touches}-touch support "
            f"(₹{support_zone.low:.0f}–₹{support_zone.high:.0f}); "
            f"RSI {rsi_prev:.1f}→{rsi_curr:.1f}; vol {volume_ratio:.2f}x; "
            f"+{upside_pct:.1f}% upside, R:R {risk_reward:.2f}x."
        )
    else:
        reason = "; ".join(failed_rules) if failed_rules else "Support Bounce setup."

    return ScanCandidate(
        ticker=ticker,
        name=name,
        sector=sector,
        strategy_name="Support Bounce",
        as_of_date=latest_date,
        close=round(close, 2),
        open=round(open_price, 2),
        ema50=round(ema50, 2),
        ema200=round(ema200, 2),
        trend_regime=trend_regime,
        rsi_prev=round(rsi_prev, 2),
        rsi_curr=round(rsi_curr, 2),
        volume=volume_curr,
        volume_avg20=vol_avg20,
        volume_ratio=volume_ratio,
        support_zone=asdict(support_zone) if support_zone else None,
        resistance_zone=asdict(resistance_zone) if resistance_zone else None,
        distance_from_support_pct=dist_pct,
        entry_price=round(close, 2),
        stop_loss=stop_loss,
        target_price=target_price,
        upside_pct=upside_pct,
        downside_pct=downside_pct,
        risk_reward=risk_reward,
        score=score,
        passed_all=passed_all,
        rules=asdict(rules),
        failed_rules=failed_rules,
        reason=reason,
    )


def _download_chunk(tickers: list[str]) -> dict[str, pd.DataFrame]:
    result: dict[str, pd.DataFrame] = {}
    if not tickers:
        return result

    raw = yf.download(
        tickers=tickers,
        period="2y",
        interval="1d",
        group_by="ticker",
        auto_adjust=True,
        threads=True,
        progress=False,
    )
    if raw is None or raw.empty:
        return result

    if len(tickers) == 1:
        ticker = tickers[0]
        if isinstance(raw.columns, pd.MultiIndex) and ticker in raw.columns.get_level_values(0):
            result[ticker] = raw[ticker]
        else:
            result[ticker] = raw
        return result

    if isinstance(raw.columns, pd.MultiIndex):
        top_level = set(raw.columns.get_level_values(0))
        for ticker in tickers:
            if ticker in top_level:
                sub = raw[ticker]
                if sub is not None and not sub.dropna(how="all").empty:
                    result[ticker] = sub
    return result


def _run_strategy_a(
    stocks: list[UniverseStock],
    *,
    universe_name: str = "nifty200",
    max_candidates: int = 10,
    max_near_misses: int = 10,
) -> dict[str, Any]:
    if not _scan_lock.acquire(blocking=False):
        raise RuntimeError("A scan is already running. Please wait for it to finish.")

    started = time.perf_counter()
    try:
        fetched_frames: dict[str, pd.DataFrame] = {}
        errors: list[str] = []

        tickers = [s.ticker for s in stocks]
        for start in range(0, len(tickers), DOWNLOAD_CHUNK_SIZE):
            chunk = tickers[start : start + DOWNLOAD_CHUNK_SIZE]
            try:
                fetched_frames.update(_download_chunk(chunk))
            except Exception as exc:
                errors.append(f"Chunk {start + 1}–{start + len(chunk)} failed: {exc}")

        analyzed: list[ScanCandidate] = []
        missing_count = 0

        for stock in stocks:
            frame = fetched_frames.get(stock.ticker)
            if frame is None:
                missing_count += 1
                continue
            cand = analyze_dataframe(stock.ticker, stock.name, stock.sector, frame)
            if cand is None:
                missing_count += 1
                continue
            analyzed.append(cand)

        if missing_count > 0:
            errors.append(f"{missing_count} ticker(s) skipped due to missing or insufficient (<{MIN_HISTORY_BARS}d) history.")

        # Funnel counts (cumulative across sequential rules)
        passed_trend = [c for c in analyzed if c.rules["trend"]]
        passed_location = [c for c in passed_trend if c.rules["location"]]
        passed_confirmation = [c for c in passed_location if c.rules["confirmation"]]
        passed_all = [c for c in passed_confirmation if c.rules["rr_gate"]]

        passed_all.sort(
            key=lambda c: (c.score, c.risk_reward or 0.0, c.volume_ratio),
            reverse=True,
        )
        shortlisted = passed_all[:max_candidates]

        # Near-misses: passed at least 3 of the 4 top-level rule groups (strictly failed 1 gate)
        near_misses = [
            c
            for c in analyzed
            if not c.passed_all
            and sum(
                1
                for key in ("trend", "location", "confirmation", "rr_gate")
                if c.rules[key]
            )
            >= 3
        ]
        # Prefer near-misses that actually have a valid multi-touch support zone and are close to ready.
        near_misses.sort(
            key=lambda c: (
                1 if c.support_zone is not None else 0,
                1 if c.target_price is not None else 0,
                c.score,
                -(c.distance_from_support_pct or 99.0),
            ),
            reverse=True,
        )
        top_near_misses = near_misses[:max_near_misses]

        duration = round(time.perf_counter() - started, 2)
        return {
            "scanned_at": datetime.now(IST).isoformat(timespec="seconds"),
            "universe": universe_name,
            "strategy_id": "strategy_a",
            "strategy_name": "Strategy A — Support Bounce",
            "duration_seconds": duration,
            "funnel": {
                "universe_count": len(stocks),
                "fetched_count": len(analyzed),
                "passed_trend": len(passed_trend),
                "passed_location": len(passed_location),
                "passed_confirmation": len(passed_confirmation),
                "passed_rr_gate": len(passed_all),
                "returned_count": len(shortlisted),
            },
            "candidates": [asdict(c) for c in shortlisted],
            "near_misses": [asdict(c) for c in top_near_misses],
            "errors": errors,
        }
    finally:
        _scan_lock.release()


@dataclass(frozen=True)
class StrategyDefinition:
    id: str
    name: str
    description: str
    enabled: bool
    runner_fn: Callable[..., dict[str, Any]] | None


STRATEGY_REGISTRY: dict[str, StrategyDefinition] = {
    "strategy_a": StrategyDefinition(
        id="strategy_a",
        name="Strategy A — Support Bounce",
        description=(
            "SciPy S/R zones · 200-EMA/sideways trend · 1–3% above multi-touch support · "
            "green candle + RSI(14) curl + volume ≥ 1.2x · R:R ≥ 2.0 (7–15% target)"
        ),
        enabled=True,
        runner_fn=_run_strategy_a,
    ),
    "strategy_b": StrategyDefinition(
        id="strategy_b",
        name="Strategy B — Resistance Breakout",
        description=(
            "Breakout above multi-touch resistance with expanding volume and pullback retest "
            "confirmation."
        ),
        enabled=False,
        runner_fn=None,
    ),
}


def list_strategies() -> list[dict[str, Any]]:
    return [
        {
            "id": strategy.id,
            "name": strategy.name,
            "description": strategy.description,
            "enabled": strategy.enabled,
        }
        for strategy in STRATEGY_REGISTRY.values()
    ]


def get_strategy(strategy_id: str) -> StrategyDefinition:
    clean_id = (strategy_id or "").strip().lower()
    if clean_id not in STRATEGY_REGISTRY:
        raise KeyError(f"Unknown strategy '{strategy_id}'.")
    return STRATEGY_REGISTRY[clean_id]


def run_strategy_scan(
    strategy_id: str,
    stocks: list[UniverseStock],
    *,
    universe_name: str = "nifty200",
    max_candidates: int = 10,
    max_near_misses: int = 10,
) -> dict[str, Any]:
    strategy = get_strategy(strategy_id)
    if not strategy.enabled or strategy.runner_fn is None:
        raise ValueError(f"Strategy '{strategy.name}' is not enabled yet (coming soon).")
    result = strategy.runner_fn(
        stocks,
        universe_name=universe_name,
        max_candidates=max_candidates,
        max_near_misses=max_near_misses,
    )
    result.setdefault("strategy_id", strategy.id)
    result.setdefault("strategy_name", strategy.name)
    return result


def run_scan(
    stocks: list[UniverseStock],
    *,
    universe_name: str = "nifty200",
    max_candidates: int = 10,
    max_near_misses: int = 10,
) -> dict[str, Any]:
    """Backward-compatible wrapper running Strategy A — Support Bounce."""
    return run_strategy_scan(
        "strategy_a",
        stocks,
        universe_name=universe_name,
        max_candidates=max_candidates,
        max_near_misses=max_near_misses,
    )
