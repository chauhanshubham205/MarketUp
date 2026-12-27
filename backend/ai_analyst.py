from __future__ import annotations

import json
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

import yfinance as yf
from dotenv import dotenv_values
from pydantic import BaseModel, Field

IST = timezone(timedelta(hours=5, minutes=30))
ENV_PATH = Path(__file__).resolve().parent / ".env"
DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"
FALLBACK_MODELS = ("gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash")
GEMINI_TIMEOUT_MS = 30000
MAX_HEADLINES = 5
MIN_REQUEST_INTERVAL_SEC = 1.5
RETRY_BACKOFF_SECONDS = (2.0, 4.0)
BATCH_SIZE = 10

_analyst_lock = threading.Lock()
_rate_limit_lock = threading.Lock()
_last_request_monotonic = 0.0
_PRICE_NUM_RE = re.compile(r"\d+(?:\.\d+)?")


class SwingExplanation(BaseModel):
    """Concise 5-point swing trade justification grounded strictly in computed metrics and news."""

    call_reason: str = Field(description="Max 1 concise sentence: why this BUY/WATCH/SKIP call makes sense right now.")
    entry_reason: str = Field(description="Max 1 concise sentence: why this entry price/zone is justified (e.g. distance from support, bounce candle).")
    stop_loss_reason: str = Field(description="Max 1 concise sentence: what invalidates the setup at this stop-loss level.")
    target_reason: str = Field(description="Max 1 concise sentence: why this target (7-15% range / next resistance) and R:R ratio are realistic.")
    key_risk: str = Field(description="Max 1 concise sentence: main risk or caveat to watch (e.g. weak volume, overhead supply, earnings/news).")


class AISignal(BaseModel):
    """Pydantic structured output schema for Phase 4 + concise swing explanation."""

    ticker: str = Field(description="Exact NSE ticker symbol matching the input payload, e.g. RELIANCE.NS")
    call: Literal["BUY", "WATCH", "SKIP"] = Field(description="Swing trade verdict")
    entry_zone: str = Field(description="Entry price range string in INR, e.g. '920 - 935'")
    stop_loss: float = Field(description="Positive stop-loss price in INR")
    target: float = Field(description="Positive target price in INR")
    confidence: int = Field(ge=1, le=10, description="Conviction score from 1 (lowest) to 10 (highest)")
    reason: str = Field(description="Concise 1-2 sentence rationale combining technicals and news context")
    swing_explanation: SwingExplanation = Field(description="Concise 5-point swing trade explanation grounded strictly in provided data")


def _read_config() -> tuple[str, str]:
    file_vals = dotenv_values(ENV_PATH) if ENV_PATH.exists() else {}
    api_key = (os.getenv("GEMINI_API_KEY") or file_vals.get("GEMINI_API_KEY") or "").strip()
    model = (
        os.getenv("GEMINI_MODEL")
        or file_vals.get("GEMINI_MODEL")
        or DEFAULT_GEMINI_MODEL
    ).strip() or DEFAULT_GEMINI_MODEL
    return api_key, model


def get_gemini_model() -> str:
    _, model = _read_config()
    return model


def get_ai_status() -> dict[str, Any]:
    api_key, model = _read_config()
    return {
        "configured": bool(api_key),
        "model": model,
        "env_file_exists": ENV_PATH.exists(),
    }


def _wait_for_rate_limit_slot(min_interval: float = MIN_REQUEST_INTERVAL_SEC) -> None:
    """Enforce gentle minimum spacing between Gemini requests for free-tier limits."""
    global _last_request_monotonic
    with _rate_limit_lock:
        now = time.monotonic()
        elapsed = now - _last_request_monotonic
        if _last_request_monotonic > 0 and elapsed < min_interval:
            time.sleep(min_interval - elapsed)
        _last_request_monotonic = time.monotonic()


def extract_headlines(news_items: list[dict[str, Any]] | None, limit: int = MAX_HEADLINES) -> list[str]:
    """Parse both yfinance 1.x nested {'content': {...}} and legacy flat news dicts."""
    if not news_items:
        return []

    headlines: list[str] = []
    seen: set[str] = set()
    for item in news_items:
        if not isinstance(item, dict):
            continue
        content = item.get("content") if isinstance(item.get("content"), dict) else item
        title = str(content.get("title") or "").strip()
        if not title or title.lower() in seen:
            continue
        seen.add(title.lower())

        provider_obj = content.get("provider")
        if isinstance(provider_obj, dict):
            source = str(provider_obj.get("displayName") or "").strip()
        else:
            source = str(content.get("publisher") or "").strip()

        pub_raw = str(content.get("pubDate") or content.get("displayTime") or "").strip()
        pub_date = pub_raw[:10] if len(pub_raw) >= 10 and pub_raw[:4].isdigit() else ""

        meta_parts = [part for part in (source, pub_date) if part]
        formatted = f"{title} ({', '.join(meta_parts)})" if meta_parts else title
        headlines.append(formatted)
        if len(headlines) >= limit:
            break

    return headlines


def fetch_recent_headlines(ticker: str, limit: int = MAX_HEADLINES) -> list[str]:
    try:
        raw_news = yf.Ticker(ticker).news
    except Exception:
        return []
    return extract_headlines(raw_news, limit=limit)


def parse_entry_midpoint(entry_zone: str, fallback_price: float) -> float:
    cleaned = (entry_zone or "").replace(",", "")
    nums = [float(match) for match in _PRICE_NUM_RE.findall(cleaned)]
    valid = [n for n in nums if n > 0]
    if len(valid) >= 2:
        return round((valid[0] + valid[1]) / 2.0, 2)
    if len(valid) == 1:
        return round(valid[0], 2)
    return round(fallback_price, 2)


def build_candidate_payload(candidate: dict[str, Any], headlines: list[str]) -> dict[str, Any]:
    """Build the compact LLM input payload specified in BRD Phase 4."""
    return {
        "ticker": candidate["ticker"],
        "company": candidate.get("name", candidate["ticker"]),
        "sector": candidate.get("sector", ""),
        "as_of_date": candidate.get("as_of_date"),
        "current_price": candidate["close"],
        "support_zone": candidate.get("support_zone"),
        "resistance_zone": candidate.get("resistance_zone"),
        "distance_from_support_pct": candidate.get("distance_from_support_pct"),
        "rsi_14_prev": candidate.get("rsi_prev"),
        "rsi_14_curr": candidate.get("rsi_curr"),
        "ema_50": candidate.get("ema50"),
        "ema_200": candidate.get("ema200"),
        "trend_regime": candidate.get("trend_regime"),
        "volume_ratio_vs_20d_avg": candidate.get("volume_ratio"),
        "suggested_stop_loss": candidate.get("stop_loss"),
        "suggested_target": candidate.get("target_price"),
        "upside_pct": candidate.get("upside_pct"),
        "downside_pct": candidate.get("downside_pct"),
        "risk_reward": candidate.get("risk_reward"),
        "passed_all_strategy_a_rules": candidate.get("passed_all", False),
        "failed_rules": candidate.get("failed_rules", []),
        "recent_news_headlines": headlines,
    }


def _build_prompt(payloads: list[dict[str, Any]]) -> str:
    return (
        "You are a disciplined NSE Indian equities swing-trading analyst.\n"
        "Evaluate each shortlisted Support Bounce setup below for a 7%–15% swing over 1–2 months.\n"
        "Use strictly the provided technical metrics and recent news headlines (do not invent prices or news).\n\n"
        "Decision rules:\n"
        "- BUY: Strong multi-touch support bounce, healthy trend/location, volume confirmation, R:R >= 2.0, and no severe negative news (earnings miss, fraud, regulatory shock, downgrade).\n"
        "- WATCH: Constructive setup near support that still lacks confirmation (e.g., red candle, low volume, falling RSI) or carries minor news uncertainty.\n"
        "- SKIP: Poor risk-to-reward, weak/broken structure, or adverse headline risk.\n\n"
        "For every ticker in the input JSON, return one structured object matching the schema:\n"
        "- ticker: exact input symbol (e.g. RELIANCE.NS)\n"
        "- call: BUY, WATCH, or SKIP\n"
        "- entry_zone: concise INR range string (e.g. '1215 - 1235')\n"
        "- stop_loss: positive float strictly below entry_zone midpoint\n"
        "- target: positive float strictly above entry_zone midpoint\n"
        "- confidence: integer 1–10\n"
        "- reason: concise 1–2 sentences citing both technicals and headline context\n"
        "- swing_explanation: object with 5 fields, EACH max 1 concise sentence grounded strictly in the provided levels/metrics/news:\n"
        "  - call_reason: why this BUY/WATCH/SKIP call makes sense right now\n"
        "  - entry_reason: why this entry price/zone is justified (distance from support, candle, RSI)\n"
        "  - stop_loss_reason: what invalidates the setup at this stop-loss level\n"
        "  - target_reason: why this target and R:R ratio are realistic\n"
        "  - key_risk: main risk or caveat to watch (weak volume, overhead resistance, news/earnings)\n\n"
        f"INPUT SETUPS:\n{json.dumps(payloads, indent=2)}"
    )


def _build_explanation_prompt(payload: dict[str, Any]) -> str:
    return (
        "You are a disciplined NSE Indian equities swing-trading analyst.\n"
        "Write a concise 5-point 'Why This Swing Trade?' explanation for the single setup below.\n"
        "Use strictly the provided prices, zones, metrics, and news headlines — do NOT invent prices, percentages, or news.\n"
        "Every single field must be at most 1 concise sentence (under 28 words).\n"
        "- call_reason: why the current call (BUY / WATCH / SKIP, or candidate status) makes sense right now.\n"
        "- entry_reason: why this entry price/zone is justified (distance from support, bounce candle, RSI).\n"
        "- stop_loss_reason: what invalidates the setup at this stop-loss level.\n"
        "- target_reason: why this target (7–15% range / next resistance) and R:R ratio are realistic.\n"
        "- key_risk: main risk or caveat to watch (e.g., weak volume, overhead supply, failed rule, news).\n\n"
        f"SETUP DATA:\n{json.dumps(payload, indent=2)}"
    )


def _call_gemini(prompt: str, *, api_key: str, model: str) -> list[AISignal]:
    from google import genai
    from google.genai import types

    client = genai.Client(
        api_key=api_key,
        http_options=types.HttpOptions(timeout=GEMINI_TIMEOUT_MS),
    )
    response = client.models.generate_content(
        model=model,
        contents=prompt,
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=list[AISignal],
            temperature=0.1,
        ),
    )

    parsed = getattr(response, "parsed", None)
    if isinstance(parsed, list) and all(isinstance(item, AISignal) for item in parsed):
        return parsed

    raw_text = (getattr(response, "text", None) or "").strip()
    if not raw_text:
        raise ValueError("Gemini returned an empty response.")

    raw_data = json.loads(raw_text)
    if not isinstance(raw_data, list):
        raise ValueError("Expected a JSON array of AI signals from Gemini.")
    return [AISignal.model_validate(item) for item in raw_data]


def _call_gemini_explanation(prompt: str, *, api_key: str, model: str) -> SwingExplanation:
    from google import genai
    from google.genai import types

    client = genai.Client(
        api_key=api_key,
        http_options=types.HttpOptions(timeout=GEMINI_TIMEOUT_MS),
    )
    response = client.models.generate_content(
        model=model,
        contents=prompt,
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=SwingExplanation,
            temperature=0.1,
        ),
    )

    parsed = getattr(response, "parsed", None)
    if isinstance(parsed, SwingExplanation):
        return parsed

    raw_text = (getattr(response, "text", None) or "").strip()
    if not raw_text:
        raise ValueError("Gemini returned an empty explanation response.")

    raw_data = json.loads(raw_text)
    if not isinstance(raw_data, dict):
        raise ValueError("Expected a JSON object for swing_explanation from Gemini.")
    return SwingExplanation.model_validate(raw_data)


def _is_transient_gemini_error(exc: Exception) -> bool:
    msg = str(exc).upper()
    return any(
        code in msg
        for code in (
            "503",
            "504",
            "429",
            "UNAVAILABLE",
            "DEADLINE_EXCEEDED",
            "RESOURCE_EXHAUSTED",
            "RATE_LIMIT",
        )
    )


def _is_rate_limit_error(exc: Exception) -> bool:
    msg = str(exc).upper()
    return any(code in msg for code in ("429", "RESOURCE_EXHAUSTED", "RATE_LIMIT"))


def _invoke_with_backoff_and_fallback(
    prompt: str,
    *,
    api_key: str,
    configured_model: str,
    llm_caller,
    sleep_fn=time.sleep,
) -> tuple[Any, str, list[str]]:
    models_to_try = list(dict.fromkeys([configured_model, *FALLBACK_MODELS]))
    warnings: list[str] = []
    last_exc: Exception | None = None

    for candidate_model in models_to_try:
        # Respect rate-limit backoff on transient errors before falling back to next model.
        for attempt in range(len(RETRY_BACKOFF_SECONDS) + 1):
            _wait_for_rate_limit_slot()
            try:
                result = llm_caller(prompt, api_key=api_key, model=candidate_model)
                if candidate_model != configured_model:
                    warnings.append(
                        f"Configured model '{configured_model}' was temporarily unavailable; used fallback '{candidate_model}'."
                    )
                return result, candidate_model, warnings
            except Exception as exc:
                last_exc = exc
                if not _is_transient_gemini_error(exc):
                    raise
                if attempt < len(RETRY_BACKOFF_SECONDS) and (
                    _is_rate_limit_error(exc) or candidate_model == models_to_try[-1]
                ):
                    sleep_fn(RETRY_BACKOFF_SECONDS[attempt])
                    continue
                break

    raise last_exc or RuntimeError("All configured Gemini models failed.")


def _normalize_explanation(expl: SwingExplanation | dict[str, Any] | None) -> dict[str, str] | None:
    if expl is None:
        return None
    if isinstance(expl, SwingExplanation):
        data = expl.model_dump()
    elif isinstance(expl, dict):
        data = expl
    else:
        return None
    return {
        "call_reason": str(data.get("call_reason") or "").strip(),
        "entry_reason": str(data.get("entry_reason") or "").strip(),
        "stop_loss_reason": str(data.get("stop_loss_reason") or "").strip(),
        "target_reason": str(data.get("target_reason") or "").strip(),
        "key_risk": str(data.get("key_risk") or "").strip(),
    }


def explain_setup(
    setup_payload: dict[str, Any],
    *,
    llm_caller=_call_gemini_explanation,
    sleep_fn=time.sleep,
) -> dict[str, Any]:
    api_key, configured_model = _read_config()
    if not api_key:
        raise PermissionError(
            "GEMINI_API_KEY is not configured. Copy backend/.env.example to backend/.env, "
            "add your free-tier Gemini API key, and try again."
        )

    prompt = _build_explanation_prompt(setup_payload)
    explanation_obj, used_model, warnings = _invoke_with_backoff_and_fallback(
        prompt,
        api_key=api_key,
        configured_model=configured_model,
        llm_caller=llm_caller,
        sleep_fn=sleep_fn,
    )
    normalized = _normalize_explanation(explanation_obj)
    if normalized is None:
        raise ValueError("Gemini returned an invalid swing explanation.")
    return {
        "swing_explanation": normalized,
        "model": used_model,
        "warnings": warnings,
    }


def analyze_candidates(
    candidates: list[dict[str, Any]],
    *,
    source: str = "candidates",
    strategy_id: str = "strategy_a",
    news_fetcher=fetch_recent_headlines,
    llm_caller=_call_gemini,
    sleep_fn=time.sleep,
) -> dict[str, Any]:
    api_key, configured_model = _read_config()
    if not api_key:
        raise PermissionError(
            "GEMINI_API_KEY is not configured. Copy backend/.env.example to backend/.env, "
            "add your free-tier Gemini API key, and try again."
        )

    if not candidates:
        raise ValueError("No candidates provided for AI analysis.")

    if not _analyst_lock.acquire(blocking=False):
        raise RuntimeError("AI analysis is already running. Please wait for it to finish.")

    try:
        payloads: list[dict[str, Any]] = []
        news_by_ticker: dict[str, list[str]] = {}
        by_ticker: dict[str, dict[str, Any]] = {}
        warnings: list[str] = []

        for cand in candidates:
            ticker = str(cand["ticker"]).strip().upper()
            by_ticker[ticker] = cand
            headlines = news_fetcher(ticker)
            news_by_ticker[ticker] = headlines
            if not headlines:
                warnings.append(f"{ticker}: no recent news headlines found on Yahoo Finance; evaluated on technicals only.")
            payloads.append(build_candidate_payload(cand, headlines))

        ai_outputs: list[AISignal] = []
        used_model = configured_model

        for start in range(0, len(payloads), BATCH_SIZE):
            chunk = payloads[start : start + BATCH_SIZE]
            prompt = _build_prompt(chunk)
            batch_outputs, batch_model, batch_warnings = _invoke_with_backoff_and_fallback(
                prompt,
                api_key=api_key,
                configured_model=configured_model,
                llm_caller=llm_caller,
                sleep_fn=sleep_fn,
            )
            used_model = batch_model
            warnings.extend(w for w in batch_warnings if w not in warnings)
            ai_outputs.extend(batch_outputs)

        enriched: list[dict[str, Any]] = []
        seen_tickers: set[str] = set()
        for item in ai_outputs:
            ticker = item.ticker.strip().upper()
            base = by_ticker.get(ticker)
            if base is None or ticker in seen_tickers:
                continue
            seen_tickers.add(ticker)

            entry_mid = parse_entry_midpoint(item.entry_zone, float(base["close"]))
            stop_loss = round(float(item.stop_loss), 2)
            target = round(float(item.target), 2)

            # Keep price levels positive and sensible for downstream 1-click paper-trade creation.
            if not (stop_loss > 0 and target > 0 and stop_loss < entry_mid < target):
                stop_loss = round(float(base["stop_loss"]), 2)
                fallback_target = base.get("target_price")
                target = round(float(fallback_target), 2) if fallback_target else round(entry_mid * 1.09, 2)
                if not (stop_loss < entry_mid < target):
                    entry_mid = round(float(base["close"]), 2)

            risk = entry_mid - stop_loss
            reward = target - entry_mid
            risk_reward = round(reward / risk, 2) if risk > 0 and reward > 0 else None
            upside_pct = round(((target - entry_mid) / entry_mid) * 100.0, 2) if entry_mid > 0 else None
            downside_pct = round(((stop_loss - entry_mid) / entry_mid) * 100.0, 2) if entry_mid > 0 else None

            metrics = {
                "support_zone": base.get("support_zone"),
                "resistance_zone": base.get("resistance_zone"),
                "distance_from_support_pct": base.get("distance_from_support_pct"),
                "ema50": base.get("ema50"),
                "ema200": base.get("ema200"),
                "trend_regime": base.get("trend_regime"),
                "rsi_prev": base.get("rsi_prev"),
                "rsi_curr": base.get("rsi_curr"),
                "volume_ratio": base.get("volume_ratio"),
                "upside_pct": upside_pct,
                "downside_pct": downside_pct,
                "passed_all": base.get("passed_all", False),
                "failed_rules": base.get("failed_rules", []),
            }

            enriched.append(
                {
                    # Core BRD Pydantic schema fields
                    "ticker": ticker,
                    "call": item.call,
                    "entry_zone": item.entry_zone.strip(),
                    "stop_loss": stop_loss,
                    "target": target,
                    "confidence": int(item.confidence),
                    "reason": item.reason.strip(),
                    "swing_explanation": _normalize_explanation(item.swing_explanation),
                    # Enriched metadata for UI & 1-click paper-trade tracking
                    "name": base.get("name", ticker),
                    "sector": base.get("sector", ""),
                    "strategy_id": strategy_id,
                    "strategy_name": base.get("strategy_name", "Support Bounce"),
                    "as_of_date": base.get("as_of_date", datetime.now(IST).date().isoformat()),
                    "current_price": base["close"],
                    "entry_price": entry_mid,
                    "upside_pct": upside_pct,
                    "downside_pct": downside_pct,
                    "risk_reward": risk_reward,
                    "volume_ratio": base.get("volume_ratio"),
                    "rsi_curr": base.get("rsi_curr"),
                    "news_headlines": news_by_ticker.get(ticker, []),
                    "metrics": metrics,
                }
            )

        call_rank = {"BUY": 0, "WATCH": 1, "SKIP": 2}
        enriched.sort(key=lambda s: (call_rank.get(s["call"], 3), -s["confidence"]))

        missing = [t for t in by_ticker if t not in seen_tickers]
        if missing:
            warnings.append(f"Gemini omitted {len(missing)} ticker(s): {', '.join(missing)}.")

        return {
            "analyzed_at": datetime.now(IST).isoformat(timespec="seconds"),
            "model": used_model,
            "source": source,
            "strategy_id": strategy_id,
            "count": len(enriched),
            "signals": enriched,
            "warnings": warnings,
        }
    finally:
        _analyst_lock.release()
