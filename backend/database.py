from __future__ import annotations

import json
import os
import sqlite3
import uuid
from collections.abc import Generator
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

ENV_PATH = Path(__file__).resolve().parent / ".env"
load_dotenv(ENV_PATH)

DB_PATH = Path(__file__).resolve().parent / "swing_scanner.db"
IST = timezone(timedelta(hours=5, minutes=30))


def _get_database_url(db_path: Path = DB_PATH) -> str:
    """Return normalized PostgreSQL DATABASE_URL when using default DB, else empty string."""
    # Honor explicit SQLite file paths passed by callers or tests.
    if db_path != DB_PATH:
        return ""
    raw = (os.getenv("DATABASE_URL") or "").strip()
    if not raw:
        return ""
    if raw.startswith("postgres://"):
        return "postgresql://" + raw[len("postgres://") :]
    if raw.startswith("postgresql+psycopg2://"):
        return "postgresql://" + raw[len("postgresql+psycopg2://") :]
    return raw


def is_postgres(db_path: Path = DB_PATH) -> bool:
    return _get_database_url(db_path).startswith("postgresql://")


class _DBConnection:
    """Thin adapter exposing a uniform execute()/insert_returning_id() API for SQLite and PostgreSQL."""

    def __init__(self, raw_conn: Any, *, pg: bool, cursor_factory: Any = None) -> None:
        self._raw = raw_conn
        self.is_postgres = pg
        self._cursor_factory = cursor_factory
        self._cursors: list[Any] = []

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> Any:
        if self.is_postgres:
            adapted = sql.replace("?", "%s")
            cur = self._raw.cursor(cursor_factory=self._cursor_factory)
            self._cursors.append(cur)
            if params:
                cur.execute(adapted, params)
            else:
                cur.execute(adapted)
            return cur
        return self._raw.execute(sql, params)

    def insert_returning_id(self, sql: str, params: tuple[Any, ...] = ()) -> int:
        if self.is_postgres:
            cur = self.execute(f"{sql.rstrip().rstrip(';')} RETURNING id", params)
            row = cur.fetchone()
            return int(row["id"])
        cur = self.execute(sql, params)
        return int(cur.lastrowid)

    def commit(self) -> None:
        self._raw.commit()

    def rollback(self) -> None:
        self._raw.rollback()

    def close(self) -> None:
        for cur in self._cursors:
            try:
                cur.close()
            except Exception:
                pass
        self._cursors.clear()
        self._raw.close()


def _normalize_row(row: Any) -> dict[str, Any]:
    data = dict(row)
    for key, value in data.items():
        if isinstance(value, (date, datetime)):
            data[key] = value.isoformat()
    return data


CREATE_PAPER_TRADES_SQL = """
CREATE TABLE IF NOT EXISTS paper_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker TEXT NOT NULL,
    strategy_name TEXT NOT NULL,
    call_type TEXT NOT NULL CHECK (call_type IN ('BUY', 'WATCH')),
    entry_price REAL NOT NULL CHECK (entry_price > 0),
    stop_loss REAL NOT NULL CHECK (stop_loss > 0),
    target_price REAL NOT NULL CHECK (target_price > 0),
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'WIN', 'LOSS', 'EXPIRED')),
    created_at DATE NOT NULL,
    closed_at DATE,
    pnl_percent REAL,
    ai_reason TEXT NOT NULL DEFAULT ''
);
"""

CREATE_PAPER_TRADES_PG_SQL = """
CREATE TABLE IF NOT EXISTS paper_trades (
    id SERIAL PRIMARY KEY,
    ticker TEXT NOT NULL,
    strategy_name TEXT NOT NULL,
    call_type TEXT NOT NULL CHECK (call_type IN ('BUY', 'WATCH')),
    entry_price DOUBLE PRECISION NOT NULL CHECK (entry_price > 0),
    stop_loss DOUBLE PRECISION NOT NULL CHECK (stop_loss > 0),
    target_price DOUBLE PRECISION NOT NULL CHECK (target_price > 0),
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'WIN', 'LOSS', 'EXPIRED')),
    created_at DATE NOT NULL,
    closed_at DATE,
    pnl_percent DOUBLE PRECISION,
    ai_reason TEXT NOT NULL DEFAULT ''
);
"""

CREATE_SCAN_CACHE_SQL = """
CREATE TABLE IF NOT EXISTS scan_cache (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    scanned_at TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    run_id TEXT,
    strategy_id TEXT,
    stage TEXT
);
"""

CREATE_AI_SIGNALS_CACHE_SQL = """
CREATE TABLE IF NOT EXISTS ai_signals_cache (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    analyzed_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
);
"""

CREATE_SCAN_RUNS_SQL = """
CREATE TABLE IF NOT EXISTS scan_runs (
    run_id TEXT PRIMARY KEY,
    strategy_id TEXT NOT NULL,
    strategy_name TEXT NOT NULL,
    universe TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'technical_done',
    scanned_at TEXT NOT NULL,
    completed_at TEXT,
    payload_json TEXT NOT NULL,
    ai_payload_json TEXT
);
"""

CREATE_SIGNALS_SQL = """
CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    ticker TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    sector TEXT NOT NULL DEFAULT '',
    strategy_id TEXT NOT NULL DEFAULT 'strategy_a',
    strategy_name TEXT NOT NULL DEFAULT 'Support Bounce',
    as_of_date TEXT NOT NULL,
    call TEXT NOT NULL CHECK (call IN ('BUY', 'WATCH', 'SKIP')),
    entry_zone TEXT NOT NULL,
    entry_price REAL NOT NULL,
    stop_loss REAL NOT NULL,
    target REAL NOT NULL,
    current_price REAL,
    risk_reward REAL,
    confidence INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    volume_ratio REAL,
    rsi_curr REAL,
    news_headlines_json TEXT NOT NULL DEFAULT '[]',
    metrics_json TEXT NOT NULL DEFAULT '{}',
    swing_explanation TEXT,
    analyzed_at TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT ''
);
"""

CREATE_SIGNALS_PG_SQL = """
CREATE TABLE IF NOT EXISTS signals (
    id SERIAL PRIMARY KEY,
    run_id TEXT,
    ticker TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    sector TEXT NOT NULL DEFAULT '',
    strategy_id TEXT NOT NULL DEFAULT 'strategy_a',
    strategy_name TEXT NOT NULL DEFAULT 'Support Bounce',
    as_of_date TEXT NOT NULL,
    call TEXT NOT NULL CHECK (call IN ('BUY', 'WATCH', 'SKIP')),
    entry_zone TEXT NOT NULL,
    entry_price DOUBLE PRECISION NOT NULL,
    stop_loss DOUBLE PRECISION NOT NULL,
    target DOUBLE PRECISION NOT NULL,
    current_price DOUBLE PRECISION,
    risk_reward DOUBLE PRECISION,
    confidence INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    volume_ratio DOUBLE PRECISION,
    rsi_curr DOUBLE PRECISION,
    news_headlines_json TEXT NOT NULL DEFAULT '[]',
    metrics_json TEXT NOT NULL DEFAULT '{}',
    swing_explanation TEXT,
    analyzed_at TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT ''
);
"""

CREATE_CANDIDATE_EXPLANATIONS_SQL = """
CREATE TABLE IF NOT EXISTS candidate_explanations (
    cache_key TEXT PRIMARY KEY,
    ticker TEXT NOT NULL,
    as_of_date TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    swing_explanation TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
"""


def _ensure_column(conn: _DBConnection, table: str, column: str, definition: str) -> None:
    if conn.is_postgres:
        rows = conn.execute(
            """
            SELECT column_name AS name
            FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = ?
            """,
            (table,),
        ).fetchall()
    else:
        rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    cols = {str(row["name"]) for row in rows}
    if column not in cols:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def _parse_json_or_none(raw: str | None) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


def _migrate_existing_scan_cache(conn: _DBConnection) -> None:
    row = conn.execute(
        "SELECT scanned_at, payload_json, run_id, strategy_id, stage FROM scan_cache WHERE id = 1"
    ).fetchone()
    if row is None:
        return

    payload = _parse_json_or_none(row["payload_json"])
    if not isinstance(payload, dict):
        return

    run_id = row["run_id"] or payload.get("run_id") or f"run_{uuid.uuid4().hex[:12]}"
    strategy_id = row["strategy_id"] or payload.get("strategy_id") or "strategy_a"
    strategy_name = str(payload.get("strategy_name") or "Strategy A — Support Bounce")
    universe = str(payload.get("universe") or "nifty200")
    stage = row["stage"] or payload.get("stage") or "technical_done"
    scanned_at = str(row["scanned_at"] or payload.get("scanned_at") or datetime.now(IST).isoformat(timespec="seconds"))

    changed = (
        payload.get("run_id") != run_id
        or payload.get("strategy_id") != strategy_id
        or payload.get("stage") != stage
    )
    if changed:
        payload["run_id"] = run_id
        payload["strategy_id"] = strategy_id
        payload["stage"] = stage
        payload_json = json.dumps(payload)
    else:
        payload_json = str(row["payload_json"])

    conn.execute(
        """
        UPDATE scan_cache
        SET run_id = ?, strategy_id = ?, stage = ?, payload_json = ?
        WHERE id = 1
        """,
        (run_id, strategy_id, stage, payload_json),
    )

    existing_run = conn.execute("SELECT run_id FROM scan_runs WHERE run_id = ?", (run_id,)).fetchone()
    if existing_run is None:
        conn.execute(
            """
            INSERT INTO scan_runs (
                run_id, strategy_id, strategy_name, universe, stage, scanned_at, completed_at, payload_json, ai_payload_json
            )
            VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)
            """,
            (run_id, strategy_id, strategy_name, universe, stage, scanned_at, payload_json),
        )


def _migrate_existing_ai_signals_cache(conn: _DBConnection) -> None:
    row = conn.execute("SELECT analyzed_at, payload_json FROM ai_signals_cache WHERE id = 1").fetchone()
    if row is None:
        return

    payload = _parse_json_or_none(row["payload_json"])
    if not isinstance(payload, dict):
        return

    analyzed_at = str(payload.get("analyzed_at") or row["analyzed_at"] or "")
    model = str(payload.get("model") or "")
    run_id = payload.get("run_id")
    signals = payload.get("signals")
    if not isinstance(signals, list) or not signals:
        return

    cache_dirty = False
    for sig in signals:
        if not isinstance(sig, dict):
            continue
        ticker = str(sig.get("ticker") or "").strip().upper()
        if not ticker:
            continue
        as_of_date = str(sig.get("as_of_date") or "")

        existing = conn.execute(
            """
            SELECT id, swing_explanation
            FROM signals
            WHERE ticker = ? AND as_of_date = ? AND analyzed_at = ?
            ORDER BY id DESC
            LIMIT 1
            """,
            (ticker, as_of_date, analyzed_at),
        ).fetchone()

        if existing is None:
            expl_obj = sig.get("swing_explanation")
            expl_json = json.dumps(expl_obj) if isinstance(expl_obj, dict) else None
            metrics = sig.get("metrics") if isinstance(sig.get("metrics"), dict) else {}
            headlines = sig.get("news_headlines") if isinstance(sig.get("news_headlines"), list) else []
            sig_id = conn.insert_returning_id(
                """
                INSERT INTO signals (
                    run_id, ticker, name, sector, strategy_id, strategy_name, as_of_date,
                    call, entry_zone, entry_price, stop_loss, target, current_price,
                    risk_reward, confidence, reason, volume_ratio, rsi_curr,
                    news_headlines_json, metrics_json, swing_explanation, analyzed_at, model
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    run_id,
                    ticker,
                    str(sig.get("name") or ticker),
                    str(sig.get("sector") or ""),
                    str(sig.get("strategy_id") or "strategy_a"),
                    str(sig.get("strategy_name") or "Support Bounce"),
                    as_of_date,
                    str(sig.get("call") or "WATCH"),
                    str(sig.get("entry_zone") or ""),
                    float(sig.get("entry_price") or sig.get("current_price") or 0.0),
                    float(sig.get("stop_loss") or 0.0),
                    float(sig.get("target") or 0.0),
                    float(sig["current_price"]) if sig.get("current_price") is not None else None,
                    float(sig["risk_reward"]) if sig.get("risk_reward") is not None else None,
                    int(sig.get("confidence") or 5),
                    str(sig.get("reason") or ""),
                    float(sig["volume_ratio"]) if sig.get("volume_ratio") is not None else None,
                    float(sig["rsi_curr"]) if sig.get("rsi_curr") is not None else None,
                    json.dumps(headlines),
                    json.dumps(metrics),
                    expl_json,
                    analyzed_at,
                    model,
                ),
            )
            if sig.get("id") != sig_id:
                sig["id"] = sig_id
                cache_dirty = True
        else:
            sig_id = int(existing["id"])
            if sig.get("id") != sig_id:
                sig["id"] = sig_id
                cache_dirty = True
            stored_expl = _parse_json_or_none(existing["swing_explanation"])
            if isinstance(stored_expl, dict) and sig.get("swing_explanation") != stored_expl:
                sig["swing_explanation"] = stored_expl
                cache_dirty = True

    if cache_dirty:
        conn.execute(
            "UPDATE ai_signals_cache SET payload_json = ? WHERE id = 1",
            (json.dumps(payload),),
        )


@contextmanager
def get_connection(db_path: Path = DB_PATH) -> Generator[_DBConnection, None, None]:
    database_url = _get_database_url(db_path)
    if database_url.startswith("postgresql://"):
        try:
            import psycopg2
            from psycopg2.extras import RealDictCursor
        except ImportError as exc:
            raise RuntimeError(
                "DATABASE_URL is set for PostgreSQL, but psycopg2-binary is not installed. "
                "Install it with: pip install psycopg2-binary"
            ) from exc

        raw_conn = psycopg2.connect(database_url, connect_timeout=10)
        conn = _DBConnection(raw_conn, pg=True, cursor_factory=RealDictCursor)
    else:
        raw_conn = sqlite3.connect(str(db_path), timeout=10.0)
        raw_conn.row_factory = sqlite3.Row
        conn = _DBConnection(raw_conn, pg=False)

    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(db_path: Path = DB_PATH) -> None:
    with get_connection(db_path) as conn:
        if conn.is_postgres:
            conn.execute(CREATE_PAPER_TRADES_PG_SQL)
            conn.execute(CREATE_SCAN_CACHE_SQL)
            conn.execute(CREATE_AI_SIGNALS_CACHE_SQL)
            conn.execute(CREATE_SCAN_RUNS_SQL)
            conn.execute(CREATE_SIGNALS_PG_SQL)
            conn.execute(CREATE_CANDIDATE_EXPLANATIONS_SQL)
        else:
            conn.execute(CREATE_PAPER_TRADES_SQL)
            conn.execute(CREATE_SCAN_CACHE_SQL)
            conn.execute(CREATE_AI_SIGNALS_CACHE_SQL)
            conn.execute(CREATE_SCAN_RUNS_SQL)
            conn.execute(CREATE_SIGNALS_SQL)
            conn.execute(CREATE_CANDIDATE_EXPLANATIONS_SQL)

        # Safe additive schema migrations (never touches paper_trades data)
        _ensure_column(conn, "scan_cache", "run_id", "TEXT")
        _ensure_column(conn, "scan_cache", "strategy_id", "TEXT")
        _ensure_column(conn, "scan_cache", "stage", "TEXT")
        _ensure_column(conn, "signals", "swing_explanation", "TEXT")
        _ensure_column(conn, "signals", "metrics_json", "TEXT NOT NULL DEFAULT '{}'")
        _ensure_column(conn, "signals", "strategy_id", "TEXT NOT NULL DEFAULT 'strategy_a'")
        _ensure_column(conn, "signals", "run_id", "TEXT")

        _migrate_existing_scan_cache(conn)
        _migrate_existing_ai_signals_cache(conn)


def save_latest_scan(
    scanned_at: str,
    payload_json: str,
    *,
    run_id: str | None = None,
    strategy_id: str | None = None,
    stage: str | None = None,
    db_path: Path = DB_PATH,
) -> None:
    parsed = _parse_json_or_none(payload_json)
    if isinstance(parsed, dict):
        run_id = run_id or parsed.get("run_id")
        strategy_id = strategy_id or parsed.get("strategy_id")
        stage = stage or parsed.get("stage")
    with get_connection(db_path) as conn:
        conn.execute(
            """
            INSERT INTO scan_cache (id, scanned_at, payload_json, run_id, strategy_id, stage)
            VALUES (1, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                scanned_at = excluded.scanned_at,
                payload_json = excluded.payload_json,
                run_id = excluded.run_id,
                strategy_id = excluded.strategy_id,
                stage = excluded.stage
            """,
            (scanned_at, payload_json, run_id, strategy_id, stage),
        )


def load_latest_scan(db_path: Path = DB_PATH) -> str | None:
    with get_connection(db_path) as conn:
        row = conn.execute(
            "SELECT payload_json, run_id, strategy_id, stage FROM scan_cache WHERE id = 1"
        ).fetchone()
        if row is None:
            return None
        parsed = _parse_json_or_none(row["payload_json"])
        if isinstance(parsed, dict):
            if row["run_id"] and not parsed.get("run_id"):
                parsed["run_id"] = row["run_id"]
            if row["strategy_id"] and not parsed.get("strategy_id"):
                parsed["strategy_id"] = row["strategy_id"]
            if row["stage"] and not parsed.get("stage"):
                parsed["stage"] = row["stage"]
            return json.dumps(parsed)
        return str(row["payload_json"])


def save_scan_run(
    *,
    run_id: str,
    strategy_id: str,
    strategy_name: str,
    universe: str,
    stage: str,
    scanned_at: str,
    payload_json: str,
    db_path: Path = DB_PATH,
) -> None:
    with get_connection(db_path) as conn:
        conn.execute(
            """
            INSERT INTO scan_runs (
                run_id, strategy_id, strategy_name, universe, stage, scanned_at, completed_at, payload_json, ai_payload_json
            )
            VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)
            ON CONFLICT(run_id) DO UPDATE SET
                strategy_id = excluded.strategy_id,
                strategy_name = excluded.strategy_name,
                universe = excluded.universe,
                stage = excluded.stage,
                scanned_at = excluded.scanned_at,
                payload_json = excluded.payload_json
            """,
            (run_id, strategy_id, strategy_name, universe, stage, scanned_at, payload_json),
        )


def load_scan_run(run_id: str, db_path: Path = DB_PATH) -> dict[str, Any] | None:
    with get_connection(db_path) as conn:
        row = conn.execute("SELECT * FROM scan_runs WHERE run_id = ?", (run_id,)).fetchone()
        if row is None:
            return None
        data = _normalize_row(row)
        data["payload"] = _parse_json_or_none(row["payload_json"])
        data["ai_payload"] = _parse_json_or_none(row["ai_payload_json"])
        return data


def mark_scan_run_complete(
    *,
    run_id: str,
    completed_at: str,
    ai_payload_json: str,
    db_path: Path = DB_PATH,
) -> None:
    with get_connection(db_path) as conn:
        run_row = conn.execute("SELECT payload_json FROM scan_runs WHERE run_id = ?", (run_id,)).fetchone()
        updated_payload_json: str | None = None
        if run_row is not None:
            parsed = _parse_json_or_none(run_row["payload_json"])
            if isinstance(parsed, dict):
                parsed["stage"] = "complete"
                updated_payload_json = json.dumps(parsed)
        if updated_payload_json is not None:
            conn.execute(
                """
                UPDATE scan_runs
                SET stage = 'complete', completed_at = ?, payload_json = ?, ai_payload_json = ?
                WHERE run_id = ?
                """,
                (completed_at, updated_payload_json, ai_payload_json, run_id),
            )
        else:
            conn.execute(
                """
                UPDATE scan_runs
                SET stage = 'complete', completed_at = ?, ai_payload_json = ?
                WHERE run_id = ?
                """,
                (completed_at, ai_payload_json, run_id),
            )

        # Keep scan_cache stage aligned if it points to this run.
        cache_row = conn.execute("SELECT run_id, payload_json FROM scan_cache WHERE id = 1").fetchone()
        if cache_row is not None and cache_row["run_id"] == run_id:
            cache_payload = _parse_json_or_none(cache_row["payload_json"])
            if isinstance(cache_payload, dict):
                cache_payload["stage"] = "complete"
                conn.execute(
                    "UPDATE scan_cache SET stage = 'complete', payload_json = ? WHERE id = 1",
                    (json.dumps(cache_payload),),
                )
            else:
                conn.execute("UPDATE scan_cache SET stage = 'complete' WHERE id = 1")


def save_latest_ai_signals(analyzed_at: str, payload_json: str, db_path: Path = DB_PATH) -> None:
    with get_connection(db_path) as conn:
        conn.execute(
            """
            INSERT INTO ai_signals_cache (id, analyzed_at, payload_json)
            VALUES (1, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                analyzed_at = excluded.analyzed_at,
                payload_json = excluded.payload_json
            """,
            (analyzed_at, payload_json),
        )


def load_latest_ai_signals(db_path: Path = DB_PATH) -> str | None:
    with get_connection(db_path) as conn:
        row = conn.execute("SELECT payload_json FROM ai_signals_cache WHERE id = 1").fetchone()
        if row is None:
            return None
        payload = _parse_json_or_none(row["payload_json"])
        if not isinstance(payload, dict):
            return str(row["payload_json"])

        signals = payload.get("signals")
        analyzed_at = str(payload.get("analyzed_at") or "")
        if isinstance(signals, list):
            for sig in signals:
                if not isinstance(sig, dict):
                    continue
                sig_id = sig.get("id")
                db_row = None
                if isinstance(sig_id, int):
                    db_row = conn.execute(
                        "SELECT id, swing_explanation FROM signals WHERE id = ?",
                        (sig_id,),
                    ).fetchone()
                if db_row is None:
                    ticker = str(sig.get("ticker") or "").strip().upper()
                    as_of_date = str(sig.get("as_of_date") or "")
                    db_row = conn.execute(
                        """
                        SELECT id, swing_explanation
                        FROM signals
                        WHERE ticker = ? AND as_of_date = ? AND analyzed_at = ?
                        ORDER BY id DESC
                        LIMIT 1
                        """,
                        (ticker, as_of_date, analyzed_at),
                    ).fetchone()
                if db_row is not None:
                    sig["id"] = int(db_row["id"])
                    sig["swing_explanation"] = _parse_json_or_none(db_row["swing_explanation"])
                elif "swing_explanation" not in sig:
                    sig["swing_explanation"] = None
        return json.dumps(payload)


def save_signals_batch(
    signals: list[dict[str, Any]],
    *,
    run_id: str | None,
    analyzed_at: str,
    model: str,
    strategy_id: str = "strategy_a",
    db_path: Path = DB_PATH,
) -> list[dict[str, Any]]:
    persisted: list[dict[str, Any]] = []
    with get_connection(db_path) as conn:
        for sig in signals:
            item = dict(sig)
            ticker = str(item["ticker"]).strip().upper()
            expl_obj = item.get("swing_explanation")
            expl_json = json.dumps(expl_obj) if isinstance(expl_obj, dict) else None
            headlines = item.get("news_headlines") if isinstance(item.get("news_headlines"), list) else []
            metrics = item.get("metrics") if isinstance(item.get("metrics"), dict) else {}
            item_strategy_id = str(item.get("strategy_id") or strategy_id)

            sig_id = conn.insert_returning_id(
                """
                INSERT INTO signals (
                    run_id, ticker, name, sector, strategy_id, strategy_name, as_of_date,
                    call, entry_zone, entry_price, stop_loss, target, current_price,
                    risk_reward, confidence, reason, volume_ratio, rsi_curr,
                    news_headlines_json, metrics_json, swing_explanation, analyzed_at, model
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    run_id,
                    ticker,
                    str(item.get("name") or ticker),
                    str(item.get("sector") or ""),
                    item_strategy_id,
                    str(item.get("strategy_name") or "Support Bounce"),
                    str(item.get("as_of_date") or ""),
                    str(item["call"]),
                    str(item.get("entry_zone") or ""),
                    float(item.get("entry_price") or item.get("current_price") or 0.0),
                    float(item["stop_loss"]),
                    float(item["target"]),
                    float(item["current_price"]) if item.get("current_price") is not None else None,
                    float(item["risk_reward"]) if item.get("risk_reward") is not None else None,
                    int(item["confidence"]),
                    str(item.get("reason") or ""),
                    float(item["volume_ratio"]) if item.get("volume_ratio") is not None else None,
                    float(item["rsi_curr"]) if item.get("rsi_curr") is not None else None,
                    json.dumps(headlines),
                    json.dumps(metrics),
                    expl_json,
                    analyzed_at,
                    model,
                ),
            )
            item["id"] = sig_id
            item["strategy_id"] = item_strategy_id
            if run_id is not None:
                item["run_id"] = run_id
            persisted.append(item)
    return persisted


def _signal_row_to_dict(row: Any) -> dict[str, Any]:
    data = _normalize_row(row)
    data["news_headlines"] = _parse_json_or_none(data.pop("news_headlines_json", "[]")) or []
    data["metrics"] = _parse_json_or_none(data.pop("metrics_json", "{}")) or {}
    data["swing_explanation"] = _parse_json_or_none(data.get("swing_explanation"))
    return data


def get_signal_by_id(signal_id: int, db_path: Path = DB_PATH) -> dict[str, Any] | None:
    with get_connection(db_path) as conn:
        row = conn.execute("SELECT * FROM signals WHERE id = ?", (signal_id,)).fetchone()
        return _signal_row_to_dict(row) if row is not None else None


def _sync_explanation_into_json_payload(
    raw_json: str | None,
    *,
    signal_id: int,
    expl_obj: dict[str, Any],
) -> str | None:
    payload = _parse_json_or_none(raw_json)
    if not isinstance(payload, dict):
        return None
    signals = payload.get("signals")
    if not isinstance(signals, list):
        return None
    updated = False
    for sig in signals:
        if isinstance(sig, dict) and sig.get("id") == signal_id:
            sig["swing_explanation"] = expl_obj
            updated = True
    return json.dumps(payload) if updated else None


def update_signal_explanation(
    *,
    signal_id: int,
    swing_explanation: dict[str, Any],
    model: str | None = None,
    db_path: Path = DB_PATH,
) -> dict[str, Any] | None:
    expl_json = json.dumps(swing_explanation)
    with get_connection(db_path) as conn:
        if model:
            conn.execute(
                "UPDATE signals SET swing_explanation = ?, model = ? WHERE id = ?",
                (expl_json, model, signal_id),
            )
        else:
            conn.execute(
                "UPDATE signals SET swing_explanation = ? WHERE id = ?",
                (expl_json, signal_id),
            )

        row = conn.execute("SELECT * FROM signals WHERE id = ?", (signal_id,)).fetchone()
        if row is None:
            return None

        cache_row = conn.execute("SELECT payload_json FROM ai_signals_cache WHERE id = 1").fetchone()
        if cache_row is not None:
            synced = _sync_explanation_into_json_payload(
                cache_row["payload_json"],
                signal_id=signal_id,
                expl_obj=swing_explanation,
            )
            if synced is not None:
                conn.execute("UPDATE ai_signals_cache SET payload_json = ? WHERE id = 1", (synced,))

        run_id = row["run_id"]
        if run_id:
            run_row = conn.execute(
                "SELECT ai_payload_json FROM scan_runs WHERE run_id = ?",
                (run_id,),
            ).fetchone()
            if run_row is not None and run_row["ai_payload_json"]:
                synced_run = _sync_explanation_into_json_payload(
                    run_row["ai_payload_json"],
                    signal_id=signal_id,
                    expl_obj=swing_explanation,
                )
                if synced_run is not None:
                    conn.execute(
                        "UPDATE scan_runs SET ai_payload_json = ? WHERE run_id = ?",
                        (synced_run, run_id),
                    )

        return _signal_row_to_dict(row)


def get_candidate_explanation(cache_key: str, db_path: Path = DB_PATH) -> dict[str, Any] | None:
    with get_connection(db_path) as conn:
        row = conn.execute(
            "SELECT * FROM candidate_explanations WHERE cache_key = ?",
            (cache_key,),
        ).fetchone()
        if row is None:
            return None
        parsed = _parse_json_or_none(row["swing_explanation"])
        if not isinstance(parsed, dict):
            return None
        return {
            "cache_key": str(row["cache_key"]),
            "ticker": str(row["ticker"]),
            "as_of_date": str(row["as_of_date"]),
            "strategy_id": str(row["strategy_id"]),
            "swing_explanation": parsed,
            "model": str(row["model"] or ""),
            "created_at": str(row["created_at"]),
        }


def save_candidate_explanation(
    *,
    cache_key: str,
    ticker: str,
    as_of_date: str,
    strategy_id: str,
    swing_explanation: dict[str, Any],
    model: str,
    created_at: str,
    db_path: Path = DB_PATH,
) -> None:
    with get_connection(db_path) as conn:
        conn.execute(
            """
            INSERT INTO candidate_explanations (
                cache_key, ticker, as_of_date, strategy_id, swing_explanation, model, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                swing_explanation = excluded.swing_explanation,
                model = excluded.model,
                created_at = excluded.created_at
            """,
            (cache_key, ticker, as_of_date, strategy_id, json.dumps(swing_explanation), model, created_at),
        )


def _row_to_dict(row: Any) -> dict[str, Any]:
    return _normalize_row(row)


def insert_trade(
    *,
    ticker: str,
    strategy_name: str,
    call_type: str,
    entry_price: float,
    stop_loss: float,
    target_price: float,
    created_at: str,
    ai_reason: str,
    db_path: Path = DB_PATH,
) -> dict[str, Any]:
    with get_connection(db_path) as conn:
        trade_id = conn.insert_returning_id(
            """
            INSERT INTO paper_trades (
                ticker,
                strategy_name,
                call_type,
                entry_price,
                stop_loss,
                target_price,
                status,
                created_at,
                closed_at,
                pnl_percent,
                ai_reason
            )
            VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, NULL, NULL, ?)
            """,
            (
                ticker,
                strategy_name,
                call_type,
                entry_price,
                stop_loss,
                target_price,
                created_at,
                ai_reason,
            ),
        )
        row = conn.execute("SELECT * FROM paper_trades WHERE id = ?", (trade_id,)).fetchone()
        return _row_to_dict(row)


def list_trades(db_path: Path = DB_PATH) -> list[dict[str, Any]]:
    with get_connection(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM paper_trades ORDER BY created_at DESC, id DESC"
        ).fetchall()
        return [_row_to_dict(r) for r in rows]


def list_active_trades(db_path: Path = DB_PATH) -> list[dict[str, Any]]:
    with get_connection(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM paper_trades WHERE status = 'ACTIVE' ORDER BY created_at ASC, id ASC"
        ).fetchall()
        return [_row_to_dict(r) for r in rows]


def close_trade(
    *,
    trade_id: int,
    status: str,
    closed_at: str,
    pnl_percent: float,
    db_path: Path = DB_PATH,
) -> dict[str, Any] | None:
    with get_connection(db_path) as conn:
        conn.execute(
            """
            UPDATE paper_trades
            SET status = ?, closed_at = ?, pnl_percent = ?
            WHERE id = ?
            """,
            (status, closed_at, pnl_percent, trade_id),
        )
        row = conn.execute("SELECT * FROM paper_trades WHERE id = ?", (trade_id,)).fetchone()
        return _row_to_dict(row) if row is not None else None


def delete_trade(trade_id: int, db_path: Path = DB_PATH) -> bool:
    with get_connection(db_path) as conn:
        cursor = conn.execute("DELETE FROM paper_trades WHERE id = ?", (trade_id,))
        return cursor.rowcount > 0


def compute_summary(trades: list[dict[str, Any]]) -> dict[str, Any]:
    total_count = len(trades)
    active_count = sum(1 for t in trades if t["status"] == "ACTIVE")
    win_count = sum(1 for t in trades if t["status"] == "WIN")
    loss_count = sum(1 for t in trades if t["status"] == "LOSS")
    expired_count = sum(1 for t in trades if t["status"] == "EXPIRED")

    decided_count = win_count + loss_count
    win_rate = round((win_count / decided_count) * 100, 2) if decided_count > 0 else None

    returns = [
        float(t["pnl_percent"])
        for t in trades
        if t["status"] in ("WIN", "LOSS", "EXPIRED") and t["pnl_percent"] is not None
    ]
    avg_return = round(sum(returns) / len(returns), 2) if returns else None

    return {
        "total_count": total_count,
        "active_count": active_count,
        "win_count": win_count,
        "loss_count": loss_count,
        "expired_count": expired_count,
        "win_rate": win_rate,
        "avg_return": avg_return,
    }
