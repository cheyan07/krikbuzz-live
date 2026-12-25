"""Single-host, lifetime & America/Los_Angeles daily quota ledger for Gemini Free Tier.

Keep unresolved reservations after a crash or ambiguous timeout so uncertain outcomes
cannot silently trigger duplicate provider requests.
"""

from __future__ import annotations

import math
import os
import sqlite3
import time
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime
from zoneinfo import ZoneInfo

PACIFIC_TZ = ZoneInfo("America/Los_Angeles")

GEMMA_MODEL = "gemini-3.1-flash-lite"
DECISION_MODEL = "gemini-decision-2"

GEMMA_ENDPOINT = (
    "https://generativelanguage.googleapis.com/v1beta/models/"
    f"{GEMMA_MODEL}:generateContent"
)
DECISION_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions"

APPROVED_MODELS = frozenset({GEMMA_MODEL, DECISION_MODEL})
APPROVED_ENDPOINTS = {
    GEMMA_MODEL: GEMMA_ENDPOINT,
    DECISION_MODEL: DECISION_ENDPOINT,
}


@dataclass(frozen=True)
class QuotaSpec:
    provider_rpm: int
    provider_input_tpm: int
    provider_rpd: int
    internal_rpm: int
    internal_input_tpm: int
    internal_rpd: int


QUOTAS: dict[str, QuotaSpec] = {
    GEMMA_MODEL: QuotaSpec(
        provider_rpm=15,
        provider_input_tpm=250000,
        provider_rpd=500,
        internal_rpm=10,
        internal_input_tpm=150000,
        internal_rpd=450,
    ),
    DECISION_MODEL: QuotaSpec(
        provider_rpm=200,
        provider_input_tpm=50000,
        provider_rpd=10000,
        internal_rpm=160,
        internal_input_tpm=40000,
        internal_rpd=8000,
    ),
}

BASE_COOLDOWN_SECONDS = 15.0
MAX_COOLDOWN_SECONDS = 120.0
AUTH_COOLDOWN_SECONDS = 300.0
MAX_RETRY_AFTER_SECONDS = 900.0
ROLLING_WINDOW_SECONDS = 60.0

LEDGER_COLUMNS = frozenset(
    {
        "id",
        "started",
        "model",
        "pt_day",
        "status",
        "input",
        "output",
        "thought_tokens",
        "error_code",
    }
)


def approved_models() -> tuple[str, str]:
    generation = os.getenv("GEMINI_GENERATION_MODEL", GEMMA_MODEL)
    decision = os.getenv("GEMINI_DECISION_MODEL", DECISION_MODEL)
    if generation != GEMMA_MODEL or decision != DECISION_MODEL:
        raise ValueError("Unapproved Gemini model selection")
    return generation, decision


def validate_endpoint(model: str, endpoint: str) -> None:
    if model not in APPROVED_MODELS or APPROVED_ENDPOINTS.get(model) != endpoint:
        raise ValueError("Unapproved Gemini model or endpoint")


def api_key() -> str:
    value = os.getenv("GEMINI_API_KEY", "").strip()
    if not value or any(ch.isspace() for ch in value):
        raise Denied("missing_key")
    return value


def pacific_day(timestamp: float | None = None) -> str:
    ts = time.time() if timestamp is None else timestamp
    return datetime.fromtimestamp(ts, tz=PACIFIC_TZ).date().isoformat()


def _bounded_env_int(name: str, ceiling: int) -> int:
    raw = os.getenv(name)
    if raw is None or raw == "":
        return ceiling
    value = int(raw)
    if value < 0 or value > ceiling:
        raise ValueError(f"Invalid quota override for {name}")
    return value


def effective_limits(model: str) -> tuple[int, int, int]:
    spec = QUOTAS[model]
    if model == GEMMA_MODEL:
        return (
            _bounded_env_int("GEMMA_RPM_LIMIT", spec.internal_rpm),
            _bounded_env_int("GEMMA_INPUT_TPM_LIMIT", spec.internal_input_tpm),
            _bounded_env_int("GEMMA_RPD_LIMIT", spec.internal_rpd),
        )
    if model == DECISION_MODEL:
        return (
            _bounded_env_int("DECISION_RPM_LIMIT", spec.internal_rpm),
            _bounded_env_int("DECISION_INPUT_TPM_LIMIT", spec.internal_input_tpm),
            _bounded_env_int("DECISION_RPD_LIMIT", spec.internal_rpd),
        )
    raise ValueError("Unapproved model")


def _lifetime_cap(name: str) -> int:
    raw = os.getenv(name, "0")
    value = int(raw)
    if value < 0:
        raise ValueError(f"Invalid lifetime cap for {name}")
    return value


class Denied(Exception):
    """Fixed categories only. No provider text, keys or configuration values."""


def _init_schema(db: sqlite3.Connection) -> None:
    existing = db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='usage'"
    ).fetchone()
    if existing:
        cols = {row["name"] for row in db.execute("PRAGMA table_info(usage)")}
        if not LEDGER_COLUMNS.issubset(cols):
            # Never wipe or ignore an incompatible legacy ledger (e.g. Bedrock usage DB).
            raise Denied("legacy_ledger")
    else:
        db.execute(
            """CREATE TABLE usage (
                id TEXT PRIMARY KEY,
                started REAL NOT NULL,
                model TEXT NOT NULL,
                pt_day TEXT NOT NULL,
                status TEXT NOT NULL,
                input INTEGER NOT NULL,
                output INTEGER NOT NULL,
                thought_tokens INTEGER NOT NULL DEFAULT 0,
                error_code TEXT
            )"""
        )
    db.execute(
        "CREATE INDEX IF NOT EXISTS usage_model_started ON usage(model, started)"
    )
    db.execute("CREATE INDEX IF NOT EXISTS usage_model_pt_day ON usage(model, pt_day)")
    db.execute(
        """CREATE TABLE IF NOT EXISTS cooldowns (
            scope TEXT PRIMARY KEY,
            until_ts REAL NOT NULL,
            failures INTEGER NOT NULL
        )"""
    )
    # Public editorial results only. A null response fences uncertain outcomes.
    # Multiple operations in a micro-batch share one provider request ID.
    db.execute(
        """CREATE TABLE IF NOT EXISTS receipts (
            operation TEXT PRIMARY KEY,
            request TEXT NOT NULL,
            response TEXT
        )"""
    )
    db.execute("CREATE INDEX IF NOT EXISTS receipts_request ON receipts(request)")
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='meter'").fetchone():
        db.execute(
            """CREATE TABLE meter AS
            SELECT
                COUNT(*) AS requests,
                COALESCE(SUM(input), 0) AS input,
                COALESCE(SUM(output), 0) AS output,
                COALESCE(SUM(thought_tokens), 0) AS thought_tokens,
                COALESCE(SUM(status = 'failed'), 0) AS failures,
                COALESCE(SUM(status = 'reserved'), 0) AS pending,
                COALESCE(MAX(CASE WHEN status = 'failed' THEN started END), 0) AS last_failure
            FROM usage"""
        )
        db.execute(
            """CREATE TRIGGER charge AFTER INSERT ON usage BEGIN
                UPDATE meter SET
                    requests = requests + 1,
                    input = input + NEW.input,
                    output = output + NEW.output,
                    thought_tokens = thought_tokens + NEW.thought_tokens,
                    pending = pending + 1;
            END"""
        )
        db.execute(
            """CREATE TRIGGER reconcile AFTER UPDATE ON usage BEGIN
                UPDATE meter SET
                    input = input + NEW.input - OLD.input,
                    output = output + NEW.output - OLD.output,
                    thought_tokens = thought_tokens + NEW.thought_tokens - OLD.thought_tokens,
                    pending = pending - (OLD.status = 'reserved') + (NEW.status = 'reserved'),
                    failures = failures - (OLD.status = 'failed') + (NEW.status = 'failed'),
                    last_failure = CASE WHEN NEW.status = 'failed' THEN MAX(last_failure, NEW.started) ELSE last_failure END;
            END"""
        )


@contextmanager
def ledger():
    with (
        closing(
            sqlite3.connect(os.getenv("AI_LEDGER", "usage.sqlite3"), timeout=0.35)
        ) as db,
        db,
    ):
        db.row_factory = sqlite3.Row
        db.execute("BEGIN IMMEDIATE")
        _init_schema(db)
        yield db


def totals(db: sqlite3.Connection) -> dict:
    return dict(db.execute("SELECT * FROM meter").fetchone())


def _model_usage(
    db: sqlite3.Connection, model: str, now: float, pt_day: str
) -> tuple[int, int, int, int]:
    cutoff = now - ROLLING_WINDOW_SECONDS
    rpm_row = db.execute(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(input), 0) AS inp "
        "FROM usage WHERE model = ? AND started > ?",
        (model, cutoff),
    ).fetchone()
    rpd_row = db.execute(
        "SELECT COUNT(*) AS cnt FROM usage WHERE model = ? AND pt_day = ?",
        (model, pt_day),
    ).fetchone()
    total_row = db.execute(
        "SELECT COUNT(*) AS cnt FROM usage WHERE model = ?",
        (model,),
    ).fetchone()
    return (
        int(rpm_row["cnt"]),
        int(rpm_row["inp"]),
        int(rpd_row["cnt"]),
        int(total_row["cnt"]),
    )


def _cooldown_active(db: sqlite3.Connection, model: str, now: float) -> float:
    rows = db.execute(
        "SELECT scope, until_ts FROM cooldowns WHERE scope IN ('global', ?)",
        (model,),
    ).fetchall()
    return max((float(r["until_ts"]) for r in rows if float(r["until_ts"]) > now), default=0.0)


def cooldown_remaining(model: str) -> int:
    """Return clamped remaining cooldown seconds for transient deferral headers."""
    if model not in APPROVED_MODELS:
        return 60
    now = time.time()
    try:
        with ledger() as db:
            until = _cooldown_active(db, model, now)
    except Exception:  # noqa: BLE001 - safe fallback delay when ledger is contended
        return 60
    if until <= now:
        return 0
    return max(5, min(300, math.ceil(until - now)))


def _check_admission(
    db: sqlite3.Connection,
    model: str,
    est_input: int,
    est_output: int,
    now: float,
    pt_day: str,
) -> None:
    if est_input < 0 or est_output < 0:
        raise ValueError("Invalid token estimate")
    if _cooldown_active(db, model, now) > now:
        raise Denied("cooldown")
    max_requests = _lifetime_cap("AI_MAX_REQUESTS")
    max_tokens = _lifetime_cap("AI_MAX_TOKENS")
    meter = totals(db)
    if (
        meter["requests"] >= max_requests
        or meter["input"]
        + meter["output"]
        + meter["thought_tokens"]
        + est_input
        + est_output
        > max_tokens
    ):
        raise Denied("budget")
    rpm_limit, input_tpm_limit, rpd_limit = effective_limits(model)
    rpm_used, tpm_used, rpd_used, _ = _model_usage(db, model, now, pt_day)
    if rpd_used >= rpd_limit:
        raise Denied("rpd")
    if rpm_used >= rpm_limit:
        raise Denied("rpm")
    if tpm_used + est_input > input_tpm_limit:
        raise Denied("tpm")


def enabled() -> bool:
    return os.getenv("AI_ENABLED") == "1"


def receipt(operation: str) -> str | None:
    with ledger() as db:
        return lookup(db, operation)


def lookup(db: sqlite3.Connection, operation: str) -> str | None:
    row = db.execute(
        "SELECT response FROM receipts WHERE operation = ?", (operation,)
    ).fetchone()
    if row is None:
        return None
    if row["response"] is None:
        raise Denied("unresolved")
    return row["response"]


def reserve(
    key: str,
    model: str,
    est_input: int,
    est_output: int,
    operation: str | None = None,
    *,
    now: float | None = None,
) -> str | None:
    if not enabled():
        raise Denied("disabled")
    approved_models()
    if model not in APPROVED_MODELS:
        raise ValueError("Unapproved Gemini model")
    api_key()
    ts = time.time() if now is None else now
    day = pacific_day(ts)
    with ledger() as db:
        if operation:
            existing = lookup(db, operation)
            if existing is not None:
                return existing
        _check_admission(db, model, est_input, est_output, ts, day)
        db.execute(
            "INSERT INTO usage(id, started, model, pt_day, status, input, output, thought_tokens, error_code) "
            "VALUES(?, ?, ?, ?, 'reserved', ?, ?, 0, NULL)",
            (key, ts, model, day, est_input, est_output),
        )
        if operation:
            db.execute(
                "INSERT INTO receipts(operation, request, response) VALUES(?, ?, NULL)",
                (operation, key),
            )
    return None


def reserve_batch(
    key: str,
    model: str,
    operations: list[str],
    est_input: int,
    est_output: int,
    *,
    now: float | None = None,
) -> tuple[dict[str, str], set[str], list[str]]:
    """Atomically partition batch operations into (cached, unresolved, to_invoke).

    If to_invoke is non-empty, reserves exactly ONE provider attempt covering those operations.
    """
    if not operations or len(set(operations)) != len(operations):
        raise ValueError("Invalid batch operations")
    if model not in APPROVED_MODELS:
        raise ValueError("Unapproved Gemini model")
    ts = time.time() if now is None else now
    day = pacific_day(ts)
    cached: dict[str, str] = {}
    unresolved: set[str] = set()
    to_invoke: list[str] = []
    with ledger() as db:
        for op in operations:
            row = db.execute(
                "SELECT response FROM receipts WHERE operation = ?", (op,)
            ).fetchone()
            if row is None:
                to_invoke.append(op)
            elif row["response"] is None:
                unresolved.add(op)
            else:
                cached[op] = row["response"]
        if not to_invoke:
            return cached, unresolved, []
        if not enabled():
            raise Denied("disabled")
        approved_models()
        api_key()
        _check_admission(db, model, est_input, est_output, ts, day)
        db.execute(
            "INSERT INTO usage(id, started, model, pt_day, status, input, output, thought_tokens, error_code) "
            "VALUES(?, ?, ?, ?, 'reserved', ?, ?, 0, NULL)",
            (key, ts, model, day, est_input, est_output),
        )
        for op in to_invoke:
            db.execute(
                "INSERT INTO receipts(operation, request, response) VALUES(?, ?, NULL)",
                (op, key),
            )
    return cached, unresolved, to_invoke


def _record_cooldown(
    db: sqlite3.Connection,
    scope: str,
    now: float,
    *,
    auth_error: bool = False,
    retry_after: float | None = None,
) -> None:
    row = db.execute(
        "SELECT failures FROM cooldowns WHERE scope = ?", (scope,)
    ).fetchone()
    failures = (int(row["failures"]) if row else 0) + 1
    if auth_error:
        delay = AUTH_COOLDOWN_SECONDS
    else:
        delay = min(MAX_COOLDOWN_SECONDS, BASE_COOLDOWN_SECONDS * (2 ** (failures - 1)))
        if retry_after is not None:
            delay = max(delay, min(MAX_RETRY_AFTER_SECONDS, retry_after))
    db.execute(
        "INSERT INTO cooldowns(scope, until_ts, failures) VALUES(?, ?, ?) "
        "ON CONFLICT(scope) DO UPDATE SET until_ts = excluded.until_ts, failures = excluded.failures",
        (scope, now + delay, failures),
    )


def _clear_cooldown(db: sqlite3.Connection, model: str) -> None:
    db.execute("DELETE FROM cooldowns WHERE scope IN ('global', ?)", (model,))


def finish(
    key: str,
    usage: tuple[int, int, int] | tuple[int, int] | None = None,
    response: str | None = None,
    *,
    rejected: bool = False,
    error_code: str | None = None,
    auth_error: bool = False,
    retry_after: float | None = None,
    now: float | None = None,
) -> None:
    ts = time.time() if now is None else now
    with ledger() as db:
        row = db.execute(
            "SELECT model, status FROM usage WHERE id = ?", (key,)
        ).fetchone()
        if row is None or row["status"] != "reserved":
            raise Denied("ledger_conflict")
        model = row["model"]
        if usage is None:
            updated = db.execute(
                "UPDATE usage SET status = 'failed', error_code = ? "
                "WHERE id = ? AND status = 'reserved'",
                (error_code or "provider_error", key),
            )
            if updated.rowcount != 1:
                raise Denied("ledger_conflict")
            scope = "global" if auth_error else model
            _record_cooldown(
                db, scope, ts, auth_error=auth_error, retry_after=retry_after
            )
        else:
            if len(usage) == 2:
                i, o = usage
                t = 0
            else:
                i, o, t = usage
            if (
                type(i) is not int
                or type(o) is not int
                or type(t) is not int
                or min(i, o, t) < 0
            ):
                raise ValueError("Invalid token counts")
            updated = db.execute(
                "UPDATE usage SET status = 'ok', input = ?, output = ?, thought_tokens = ?, error_code = ? "
                "WHERE id = ? AND status = 'reserved'",
                (i, o, t, error_code, key),
            )
            if updated.rowcount != 1:
                raise Denied("ledger_conflict")
            _clear_cooldown(db, model)
        if rejected:
            # Definitive rejection (not an ambiguous timeout): clear receipt so Mongo bounds retries.
            db.execute("DELETE FROM receipts WHERE request = ?", (key,))
        elif response is not None:
            db.execute(
                "UPDATE receipts SET response = ? WHERE request = ?", (response, key)
            )


def finish_batch(
    key: str,
    usage: tuple[int, int, int] | None,
    accepted: dict[str, str],
    rejected_ops: list[str],
    *,
    error_code: str | None = None,
    auth_error: bool = False,
    retry_after: float | None = None,
    now: float | None = None,
) -> None:
    """Reconcile a micro-batch provider call with per-item receipt commit or rejection."""
    ts = time.time() if now is None else now
    with ledger() as db:
        row = db.execute(
            "SELECT model, status FROM usage WHERE id = ?", (key,)
        ).fetchone()
        if row is None or row["status"] != "reserved":
            raise Denied("ledger_conflict")
        model = row["model"]
        if usage is None:
            updated = db.execute(
                "UPDATE usage SET status = 'failed', error_code = ? "
                "WHERE id = ? AND status = 'reserved'",
                (error_code or "provider_error", key),
            )
            if updated.rowcount != 1:
                raise Denied("ledger_conflict")
            scope = "global" if auth_error else model
            _record_cooldown(
                db, scope, ts, auth_error=auth_error, retry_after=retry_after
            )
        else:
            i, o, t = usage
            if (
                type(i) is not int
                or type(o) is not int
                or type(t) is not int
                or min(i, o, t) < 0
            ):
                raise ValueError("Invalid token counts")
            updated = db.execute(
                "UPDATE usage SET status = 'ok', input = ?, output = ?, thought_tokens = ?, error_code = ? "
                "WHERE id = ? AND status = 'reserved'",
                (i, o, t, error_code, key),
            )
            if updated.rowcount != 1:
                raise Denied("ledger_conflict")
            _clear_cooldown(db, model)
        for op, payload in accepted.items():
            db.execute(
                "UPDATE receipts SET response = ? WHERE request = ? AND operation = ?",
                (payload, key, op),
            )
        for op in rejected_ops:
            db.execute(
                "DELETE FROM receipts WHERE request = ? AND operation = ?", (key, op)
            )


def health() -> dict:
    now = time.time()
    day = pacific_day(now)
    with ledger() as db:
        u = totals(db)
        models_status = {}
        any_cooling = False
        for model in (GEMMA_MODEL, DECISION_MODEL):
            spec = QUOTAS[model]
            rpm_limit, tpm_limit, rpd_limit = effective_limits(model)
            rpm_used, tpm_used, rpd_used, total_used = _model_usage(db, model, now, day)
            until = _cooldown_active(db, model, now)
            cooling = until > now
            any_cooling = any_cooling or cooling
            models_status[model] = {
                "rpm_used": rpm_used,
                "rpm_limit": rpm_limit,
                "input_tpm_used": tpm_used,
                "input_tpm_limit": tpm_limit,
                "rpd_used": rpd_used,
                "rpd_limit": rpd_limit,
                "total_requests": total_used,
                "provider_quota": {
                    "rpm": spec.provider_rpm,
                    "input_tpm": spec.provider_input_tpm,
                    "rpd": spec.provider_rpd,
                },
                "cooling_down": cooling,
                "cooldown_until": round(until, 3) if cooling else 0,
            }
    return {
        "process": "ok",
        "provider": "google-gemini",
        "enabled": enabled(),
        "pt_day": day,
        "reset_timezone": "America/Los_Angeles",
        "api_key_configured": bool(os.getenv("GEMINI_API_KEY", "").strip()),
        "models": models_status,
        "usage": u,
        "max_requests": _lifetime_cap("AI_MAX_REQUESTS"),
        "max_tokens": _lifetime_cap("AI_MAX_TOKENS"),
        "cooling_down": any_cooling,
    }
