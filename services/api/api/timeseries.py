"""Non-blocking batched time-series tick recorder & query helper.

Uses TimescaleDB hypertable + `time_bucket()` when running on PostgreSQL with the
TimescaleDB extension (e.g., Railway / Docker Compose), and falls back cleanly to
standard SQLite / PostgreSQL aggregation locally.
"""

from __future__ import annotations

import threading
import time
from datetime import datetime, timezone
from functools import lru_cache
from typing import Any

from sqlalchemy import text

from .db import MarketTickRecord, SessionLocal, engine, is_timescaledb_enabled

_BUCKET_MAP = {
    "1m": ("1 minute", 60),
    "5m": ("5 minutes", 300),
    "15m": ("15 minutes", 900),
    "1h": ("1 hour", 3600),
    "1d": ("1 day", 86400),
}


def _parse_ts(raw: Any) -> datetime:
    if isinstance(raw, (int, float)):
        sec = raw / 1000.0 if raw > 1e12 else float(raw)
        return datetime.fromtimestamp(sec, tz=timezone.utc)
    if isinstance(raw, str) and raw:
        try:
            return datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            pass
    return datetime.now(timezone.utc)


class TickRecorder:
    def __init__(self, flush_interval: float = 2.0, batch_size: int = 100) -> None:
        self.flush_interval = flush_interval
        self.batch_size = batch_size
        self._lock = threading.Lock()
        self._buffer: list[dict[str, Any]] = []
        self._last_flush = time.monotonic()
        self._total_written = 0
        self._total_dropped = 0
        self._max_buffer = 5000

    def enqueue(self, tick: dict[str, Any]) -> None:
        if not isinstance(tick, dict) or tick.get("mode") == "depth":
            return
        ltp = tick.get("ltp")
        if ltp is None:
            return
        inst = str(tick.get("instrument") or "").strip()
        if not inst:
            return
        row = {
            "ts": _parse_ts(tick.get("timestamp")),
            "instrument_id": inst,
            "ltp": float(ltp),
            "bid": float(tick["bid"]) if tick.get("bid") is not None else None,
            "ask": float(tick["ask"]) if tick.get("ask") is not None else None,
            "volume": float(tick["volume"]) if tick.get("volume") is not None else None,
            "oi": float(tick["oi"]) if tick.get("oi") is not None else None,
            "source": str(tick.get("source") or "indstocks_ws")[:32],
        }
        should_flush = False
        with self._lock:
            if len(self._buffer) >= self._max_buffer:
                self._total_dropped += 1
                return
            self._buffer.append(row)
            if len(self._buffer) >= self.batch_size or (time.monotonic() - self._last_flush) >= self.flush_interval:
                should_flush = True
        if should_flush:
            threading.Thread(target=self.flush, daemon=True).start()

    def flush(self) -> int:
        with self._lock:
            if not self._buffer:
                return 0
            batch = self._buffer
            self._buffer = []
            self._last_flush = time.monotonic()
        try:
            with SessionLocal() as db:
                db.bulk_insert_mappings(MarketTickRecord, batch)  # type: ignore[arg-type]
                db.commit()
            with self._lock:
                self._total_written += len(batch)
            return len(batch)
        except Exception:
            with self._lock:
                self._total_dropped += len(batch)
            return 0

    def status(self) -> dict[str, Any]:
        with self._lock:
            buffered = len(self._buffer)
            written = self._total_written
            dropped = self._total_dropped
        return {
            "dialect": engine.dialect.name,
            "timescaledb_hypertable": is_timescaledb_enabled(),
            "buffered_ticks": buffered,
            "written_ticks_session": written,
            "dropped_ticks_session": dropped,
        }

    def query_ticks(self, instrument: str, limit: int = 200) -> list[dict[str, Any]]:
        bare = instrument.split(":", 1)[1] if ":" in instrument else instrument
        with SessionLocal() as db:
            rows = (
                db.query(MarketTickRecord)
                .filter(MarketTickRecord.instrument_id.in_([instrument, bare]))
                .order_by(MarketTickRecord.ts.desc())
                .limit(min(max(limit, 1), 1000))
                .all()
            )
        return [
            {
                "ts": r.ts.isoformat(),
                "instrument_id": r.instrument_id,
                "ltp": r.ltp,
                "bid": r.bid,
                "ask": r.ask,
                "volume": r.volume,
                "oi": r.oi,
                "source": r.source,
            }
            for r in reversed(rows)
        ]

    def query_ohlcv(self, instrument: str, bucket: str = "1m", limit: int = 200) -> list[dict[str, Any]]:
        interval_sql, bucket_sec = _BUCKET_MAP.get(bucket, _BUCKET_MAP["1m"])
        bare = instrument.split(":", 1)[1] if ":" in instrument else instrument
        lim = min(max(limit, 1), 1000)

        if is_timescaledb_enabled():
            sql = text(
                f"""
                SELECT
                    time_bucket(INTERVAL '{interval_sql}', ts) AS bucket_ts,
                    first(ltp, ts) AS open,
                    max(ltp) AS high,
                    min(ltp) AS low,
                    last(ltp, ts) AS close,
                    count(*) AS ticks
                FROM market_ticks
                WHERE instrument_id IN (:inst, :bare) AND ltp IS NOT NULL
                GROUP BY bucket_ts
                ORDER BY bucket_ts DESC
                LIMIT :lim
                """
            )
            with engine.connect() as conn:
                rows = conn.execute(sql, {"inst": instrument, "bare": bare, "lim": lim}).fetchall()
            return [
                {
                    "time": int(r.bucket_ts.timestamp()),
                    "open": float(r.open),
                    "high": float(r.high),
                    "low": float(r.low),
                    "close": float(r.close),
                    "ticks": int(r.ticks),
                }
                for r in reversed(rows)
            ]

        # Portable Python resampling fallback (SQLite / plain Postgres)
        ticks = self.query_ticks(instrument, limit=max(lim * 20, 500))
        buckets: dict[int, dict[str, Any]] = {}
        for t in ticks:
            if t["ltp"] is None:
                continue
            ts_sec = int(datetime.fromisoformat(t["ts"].replace("Z", "+00:00")).timestamp())
            bt = (ts_sec // bucket_sec) * bucket_sec
            price = float(t["ltp"])
            if bt not in buckets:
                buckets[bt] = {"time": bt, "open": price, "high": price, "low": price, "close": price, "ticks": 1}
            else:
                b = buckets[bt]
                b["high"] = max(b["high"], price)
                b["low"] = min(b["low"], price)
                b["close"] = price
                b["ticks"] += 1
        return sorted(buckets.values(), key=lambda x: x["time"])[-lim:]


@lru_cache(maxsize=1)
def get_tick_recorder() -> TickRecorder:
    return TickRecorder()
