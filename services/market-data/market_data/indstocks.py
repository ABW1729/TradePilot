"""INDstocks Instrument Master CSV sync & WebSocket price-feed adapter.

Based on official INDstocks API docs:
- Instrument Master: GET https://api.indstocks.com/market/instruments?source={equity|fno|index|mcx}
  Header: Authorization: <INDSTOCKS_ACCESS_TOKEN>
- Price Feed WebSocket: wss://ws-prices.indstocks.com/api/v1/ws/prices
  Header: Authorization: <INDSTOCKS_ACCESS_TOKEN>
  Token format: SEGMENT:TOKEN (e.g. NSE:2885, NIDX:26000, NFO:51011)
  Subscribe payload: {"action": "subscribe", "mode": "full", "instruments": ["NSE:2885"]}
"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import os
import random
from datetime import date, datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any

import httpx

from instrument_master import get_default_instrument_master

DEFAULT_API_BASE = "https://api.indstocks.com"
DEFAULT_WS_URL = "wss://ws-prices.indstocks.com/api/v1/ws/prices"
CACHE_DIR = Path(__file__).resolve().parents[3] / "data" / "indstocks"


def _ws_prefix(exchange: str, segment: str, inst_type: str, source_name: str = "") -> str:
    ex = (exchange or "NSE").upper()
    seg = (segment or "").upper()
    it = (inst_type or "").upper()
    src = (source_name or "").lower()
    if src == "mcx" or "MCX" in ex or "MCX" in seg or "COMMODITY" in seg:
        return "MCX"
    if src == "index" or "IDX" in seg or "INDEX" in it:
        return "NIDX" if ex == "NSE" else "BIDX"
    if src == "fno" or seg in ("D", "FO", "FNO", "NFO", "BFO") or "OPT" in it or "FUT" in it:
        return "NFO" if ex == "NSE" else "BFO"
    return "BSE" if ex == "BSE" else "NSE"


class INDstocksInstrumentStore:
    """Downloads, caches daily, and searches the INDstocks CSV instrument master."""

    def __init__(self) -> None:
        self.api_base = os.getenv("INDSTOCKS_API_BASE", DEFAULT_API_BASE).rstrip("/")
        self.ws_url = os.getenv("INDSTOCKS_WS_URL", DEFAULT_WS_URL).strip()
        self.access_token = os.getenv("INDSTOCKS_ACCESS_TOKEN", "").strip()
        self.client_id = os.getenv("INDSTOCKS_CLIENT_ID", "").strip()
        self.token_expires_at: int | None = None
        self._records: list[dict[str, Any]] = []
        self._search_hay: list[str] = []
        self._prefix_index: dict[str, list[int]] = {}
        self._lot_by_token: dict[str, int] = {}
        self._lot_by_security_id: dict[str, int] = {}
        self._lot_by_underlying: dict[str, int] = {}
        self._expiries_by_underlying: dict[str, list[str]] = {}
        self._equity_by_symbol: dict[str, dict[str, Any]] = {}
        self._candle_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._candle_cache_max = 200
        self._candle_hits = 0
        self._candle_misses = 0
        self._last_synced: str | None = None
        self._loaded_sources: list[str] = []
        self._load_local_cache()

    def _build_search_index(self) -> None:
        hay_list: list[str] = []
        prefix_idx: dict[str, list[int]] = {}
        lot_by_tok: dict[str, int] = {}
        lot_by_sec: dict[str, int] = {}
        lot_by_und: dict[str, int] = {}
        exp_sets: dict[str, set[str]] = {}
        eq_by_sym: dict[str, dict[str, Any]] = {}
        today_iso = date.today().isoformat()
        for i, r in enumerate(self._records):
            sym = r["trading_symbol"].upper()
            name = r["name"].upper()
            tok = r["ws_token"].upper()
            sec = r["security_id"].upper()
            ls = max(1, int(r.get("lot_size") or 1))
            lot_by_tok[tok] = ls
            lot_by_sec[sec] = ls
            extra_parts: list[str] = []
            if r["source"] in ("fno", "mcx"):
                stk_raw = str(r.get("strike") or "").strip()
                if stk_raw:
                    try:
                        stk_f = float(stk_raw)
                        extra_parts.append(str(int(stk_f)) if stk_f.is_integer() else str(stk_f))
                    except ValueError:
                        extra_parts.append(stk_raw.upper())
                opt_t = str(r.get("option_type") or "").upper().strip()
                if opt_t:
                    extra_parts.append(opt_t)
                exp_raw = str(r.get("expiry") or "").strip()
                if exp_raw:
                    exp_tok = exp_raw.split()[0]
                    exp_dt = None
                    try:
                        exp_dt = datetime.strptime(exp_tok, "%m/%d/%Y").date()
                    except ValueError:
                        try:
                            exp_dt = date.fromisoformat(exp_tok[:10])
                        except ValueError:
                            exp_dt = None
                    if exp_dt is not None:
                        mmm = exp_dt.strftime("%b").upper()
                        dd = exp_dt.strftime("%d")
                        dd_i = str(exp_dt.day)
                        yyyy = str(exp_dt.year)
                        extra_parts.append(
                            f"{exp_dt.isoformat()} {dd}{mmm} {dd_i}{mmm} {dd} {mmm} {mmm} {dd} {mmm}{yyyy} {dd}{mmm}{yyyy}"
                        )
            hay_list.append(f"{sym} {sym.replace('-', ' ')} {name} {tok} {' '.join(extra_parts)}".strip())
            seen_keys: set[str] = set()
            for word in (sym.split()[0] if sym else "", name.split()[0] if name else ""):
                if len(word) >= 2:
                    key = word[:2]
                    if key not in seen_keys:
                        seen_keys.add(key)
                        prefix_idx.setdefault(key, []).append(i)
            if r["source"] == "equity" and r["exchange"] == "NSE":
                base = sym[:-3] if sym.endswith("-EQ") else sym
                if base and base not in eq_by_sym:
                    eq_by_sym[base] = r
                if sym and sym not in eq_by_sym:
                    eq_by_sym[sym] = r
            # Pre-index F&O / MCX lot sizes and upcoming expiries by underlying
            if r["source"] in ("fno", "mcx"):
                und = sym.split("-", 1)[0].split(" ", 1)[0]
                if und:
                    if ls > 1 and und not in lot_by_und:
                        lot_by_und[und] = ls
                    exp = r.get("expiry")
                    if exp:
                        token = exp.split()[0]
                        iso = ""
                        try:
                            iso = datetime.strptime(token, "%m/%d/%Y").date().isoformat()
                        except ValueError:
                            try:
                                iso = date.fromisoformat(token[:10]).isoformat()
                            except ValueError:
                                iso = ""
                        if iso and iso >= today_iso:
                            exp_sets.setdefault(und, set()).add(iso)
        self._search_hay = hay_list
        self._prefix_index = prefix_idx
        self._lot_by_token = lot_by_tok
        self._lot_by_security_id = lot_by_sec
        self._lot_by_underlying = lot_by_und
        self._expiries_by_underlying = {k: sorted(v) for k, v in exp_sets.items()}
        self._equity_by_symbol = eq_by_sym

    @property
    def configured(self) -> bool:
        return bool(self._token())

    def _token(self) -> str:
        if self.access_token:
            return self.access_token
        return os.getenv("INDSTOCKS_ACCESS_TOKEN", "").strip()

    def generate_token_totp(self, totp: str, mpin: str | None = None, client_id: str | None = None) -> dict[str, Any]:
        """Generate an INDstocks access token via official Method 2 (TOTP).

        Endpoint: POST https://api.indmoney.com/generate/token
        Header:   x-api-key: <INDSTOCKS_CLIENT_ID>
        Body:     {"mpin": "<INDSTOCKS_MPIN>", "totp": "123456"}
        Returns:  {"token": "eyJ...", "expires_in": <unix-timestamp>}

        Security: MPIN, TOTP, and the returned token are never logged or returned in API output.
        """
        api_key = (client_id or self.client_id or os.getenv("INDSTOCKS_CLIENT_ID", "")).strip()
        resolved_mpin = (mpin or os.getenv("INDSTOCKS_MPIN", "")).strip()
        if not api_key:
            return {
                "ok": False,
                "error": "Missing INDSTOCKS_CLIENT_ID (x-api-key). Add it to .env or pass client_id.",
            }
        if not resolved_mpin:
            return {
                "ok": False,
                "error": "Missing INDSTOCKS_MPIN. Add it to .env or pass mpin.",
            }
        try:
            with httpx.Client(timeout=15.0) as client:
                resp = client.post(
                    "https://api.indmoney.com/generate/token",
                    headers={"x-api-key": api_key, "Content-Type": "application/json"},
                    json={"mpin": resolved_mpin, "totp": totp.strip()},
                )
                if resp.status_code >= 400:
                    return {
                        "ok": False,
                        "status_code": resp.status_code,
                        "error": resp.text,
                    }
                data = resp.json()
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

        token = str(data.get("token", "")).strip()
        if not token:
            return {"ok": False, "error": "INDmoney token endpoint did not return a 'token' field."}

        self.access_token = token
        self.client_id = api_key
        exp = data.get("expires_in")
        self.token_expires_at = int(exp) if exp else None
        return {
            "ok": True,
            "expires_in": self.token_expires_at,
            "note": "Token activated in memory for CSV sync & WebSocket streaming (valid until next 07:00 IST).",
        }

    def status(self) -> dict[str, Any]:
        return {
            "provider": "indstocks",
            "configured": self.configured,
            "client_id_configured": bool(self.client_id or os.getenv("INDSTOCKS_CLIENT_ID", "").strip()),
            "mpin_configured": bool(os.getenv("INDSTOCKS_MPIN", "").strip()),
            "token_expires_at": self.token_expires_at,
            "api_base": self.api_base,
            "ws_url": self.ws_url,
            "cached_instruments": len(self._records),
            "indexed_prefixes": len(self._prefix_index),
            "candle_cache_hits": self._candle_hits,
            "candle_cache_misses": self._candle_misses,
            "loaded_sources": self._loaded_sources,
            "last_synced": self._last_synced,
            "using_fallback_master": len(self._records) == 0,
        }

    def _parse_csv(self, text: str, source_name: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        # Per indmoney-api-docs.md: `source=index` has 3 columns (EXCH,SEGMENT,SECURITY_ID)
        # where the 2nd column (labelled SEGMENT) actually holds the index name.
        if source_name == "index":
            reader_rows = csv.reader(io.StringIO(text))
            header_skipped = False
            for cols in reader_rows:
                if not cols or len(cols) < 3:
                    continue
                if not header_skipped and cols[0].strip().upper() == "EXCH":
                    header_skipped = True
                    continue
                exch, index_name, sec_id = cols[0].strip(), cols[1].strip(), cols[2].strip()
                if not sec_id:
                    continue
                prefix = "NIDX" if exch.upper() == "NSE" else "BIDX"
                out.append(
                    {
                        "security_id": sec_id,
                        "ws_token": f"{prefix}:{sec_id}",
                        "exchange": exch,
                        "segment": "IDX",
                        "source": "index",
                        "instrument_type": "INDEX",
                        "trading_symbol": index_name,
                        "name": index_name,
                        "expiry": None,
                        "strike": None,
                        "option_type": None,
                        "lot_size": 1,
                        "tick_size": 0.05,
                    }
                )
            return out

        reader = csv.DictReader(io.StringIO(text))
        for row in reader:
            norm = {k.strip().upper(): (v.strip() if isinstance(v, str) else "") for k, v in row.items() if k}
            sec_id = norm.get("SECURITY_ID") or ""
            if not sec_id:
                continue
            exch = norm.get("EXCH") or "NSE"
            seg = norm.get("SEGMENT") or source_name.upper()
            inst_type = norm.get("INSTRUMENT_NAME") or source_name.upper()
            trading_symbol = norm.get("TRADING_SYMBOL") or norm.get("CUSTOM_SYMBOL") or norm.get("SYMBOL_NAME") or sec_id
            name = norm.get("CUSTOM_SYMBOL") or norm.get("UNDERLYING_SCRIP_NAME") or norm.get("SYMBOL_NAME") or trading_symbol
            expiry = norm.get("EXPIRY_DATE") or None
            strike = norm.get("STRIKE_PRICE") or None
            opt_type = norm.get("OPTION_TYPE") or None
            lot_units = norm.get("LOT_UNITS") or "1"
            tick_paise = norm.get("TICK_SIZE") or "5"
            try:
                tick_rs = round(float(tick_paise) / 100.0, 4)
            except ValueError:
                tick_rs = 0.05
            prefix = _ws_prefix(exch, seg, inst_type, source_name=source_name)
            out.append(
                {
                    "security_id": sec_id,
                    "ws_token": f"{prefix}:{sec_id}",
                    "exchange": exch,
                    "segment": seg,
                    "source": source_name,
                    "instrument_type": inst_type,
                    "trading_symbol": trading_symbol,
                    "name": name,
                    "expiry": expiry,
                    "strike": strike,
                    "option_type": opt_type,
                    "lot_size": int(float(lot_units)) if lot_units else 1,
                    "tick_size": tick_rs,
                }
            )
        return out

    def _load_local_cache(self) -> None:
        if not CACHE_DIR.exists():
            return
        loaded: list[dict[str, Any]] = []
        sources: list[str] = []
        for src in ("equity", "index", "fno", "mcx"):
            p = CACHE_DIR / f"{src}.csv"
            if p.exists():
                try:
                    loaded.extend(self._parse_csv(p.read_text(encoding="utf-8", errors="ignore"), src))
                    sources.append(src)
                except Exception:
                    continue
        if loaded:
            self._records = loaded
            self._loaded_sources = sources
            self._build_search_index()
            self._last_synced = datetime.fromtimestamp(
                max((CACHE_DIR / f"{s}.csv").stat().st_mtime for s in sources),
                tz=timezone.utc,
            ).isoformat()

    def sync(self, sources: list[str] | None = None) -> dict[str, Any]:
        token = self._token()
        if not token:
            return {
                "ok": False,
                "error": "Set INDSTOCKS_ACCESS_TOKEN in .env to download the live INDstocks instrument master CSV.",
                **self.status(),
            }
        chosen = sources or ["equity", "index", "fno", "mcx"]
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        headers = {"Authorization": token}
        new_records: list[dict[str, Any]] = []
        synced_sources: list[str] = []
        errors: list[str] = []

        with httpx.Client(timeout=45.0) as client:
            for src in chosen:
                url = f"{self.api_base}/market/instruments?source={src}"
                try:
                    resp = client.get(url, headers=headers)
                    resp.raise_for_status()
                    (CACHE_DIR / f"{src}.csv").write_text(resp.text, encoding="utf-8")
                    parsed = self._parse_csv(resp.text, src)
                    new_records.extend(parsed)
                    synced_sources.append(src)
                except Exception as exc:
                    errors.append(f"{src}: {exc}")

        if synced_sources:
            self._load_local_cache()
        return {
            "ok": len(synced_sources) > 0,
            "synced_sources": synced_sources,
            "errors": errors,
            "total_records": len(self._records),
        }

    def get_historical_candles(
        self,
        ws_token: str,
        interval: str = "15minute",
        days: int = 5,
        before_ts: int | None = None,
    ) -> dict[str, Any]:
        """Fetch real OHLCV candles from INDstocks `/market/historical/{interval}`.

        Converts WS token format (`NSE:2885`, `MCX:581707`) to REST format (`NSE_2885`, `MCX_581707`).
        Automatically chunks ranges exceeding INDstocks' per-call limits:
        - 1minute / 5minute / 15minute: max 7 days per call
        - 60minute: max 15 days per call
        - 1day: max 365 days per call
        Supports `before_ts` (epoch seconds) for lazy scroll-back pagination.
        """
        import time as _time

        token = self._token()
        if not token:
            return {"ok": False, "error": "INDSTOCKS_ACCESS_TOKEN not configured.", "candles": []}

        scrip_code = ws_token.strip().replace(":", "_").upper()
        legacy_aliases = {
            "NSE_NIFTY": "NIDX_40000001",
            "NSE_NIFTY 50": "NIDX_40000001",
            "NSE_RELIANCE": "NSE_2885",
            "NSE_TCS": "NSE_11536",
            "NSE_INFY": "NSE_1594",
            "NSE_HDFCBANK": "NSE_1333",
        }
        scrip_code = legacy_aliases.get(scrip_code, scrip_code)
        interval_map = {
            "1m": "1minute",
            "5m": "5minute",
            "15m": "15minute",
            "1hour": "60minute",
            "1h": "60minute",
            "1d": "1day",
        }
        interval = interval_map.get(interval.lower().strip(), interval)
        ttl_map = {"1minute": 30.0, "5minute": 60.0, "15minute": 120.0, "60minute": 300.0, "1day": 3600.0}
        max_chunk_days_map = {"1minute": 7, "5minute": 7, "15minute": 7, "60minute": 15, "1day": 365}
        ttl = ttl_map.get(interval, 60.0)
        chunk_days = max_chunk_days_map.get(interval, 7)

        # Historical pages before `before_ts` are immutable, so cache them longer
        if before_ts is not None:
            ttl = max(ttl, 3600.0)

        cache_key = f"{scrip_code}:{interval}:{days}:{before_ts or 'latest'}"
        now_mono = _time.monotonic()
        cached = self._candle_cache.get(cache_key)
        if cached and (now_mono - cached[0]) <= ttl:
            self._candle_hits += 1
            return {**cached[1], "cache_hit": True}
        self._candle_misses += 1

        day_ms = 24 * 60 * 60 * 1000
        end_ms = int(before_ts * 1000) if before_ts is not None else int(_time.time() * 1000)
        target_start_ms = end_ms - (max(days, 1) * day_ms)
        chunk_ms = chunk_days * day_ms

        merged: dict[int, dict[str, Any]] = {}
        last_error: str | None = None
        cursor_end = end_ms
        max_chunks = 6

        try:
            with httpx.Client(timeout=20.0) as client:
                chunks_done = 0
                while cursor_end > target_start_ms and chunks_done < max_chunks:
                    cursor_start = max(target_start_ms, cursor_end - chunk_ms)
                    url = (
                        f"{self.api_base}/market/historical/{interval}"
                        f"?scrip-codes={scrip_code}&start_time={cursor_start}&end_time={cursor_end}"
                    )
                    resp = client.get(url, headers={"Authorization": token})
                    if resp.status_code >= 400:
                        last_error = f"HTTP {resp.status_code}: {resp.text[:200]}"
                        break
                    body = resp.json()
                    if not body.get("success"):
                        last_error = str(body)[:200]
                        break
                    raw_candles = (body.get("data") or {}).get(scrip_code, {}).get("candles") or []
                    for c in raw_candles:
                        if "ts" in c and "o" in c:
                            ts = int(c["ts"])
                            if before_ts is not None and ts >= before_ts:
                                continue
                            merged[ts] = {
                                "time": ts,
                                "open": float(c["o"]),
                                "high": float(c["h"]),
                                "low": float(c["l"]),
                                "close": float(c["c"]),
                                "volume": float(c.get("v", 0)),
                            }
                    cursor_end = cursor_start - 1000
                    chunks_done += 1
        except Exception as exc:
            last_error = str(exc)

        if not merged and last_error:
            return {"ok": False, "scrip_code": scrip_code, "error": last_error, "candles": []}

        deduped = [merged[k] for k in sorted(merged.keys())]
        result = {
            "ok": True,
            "source": "indstocks_historical",
            "scrip_code": scrip_code,
            "interval": interval,
            "lot_size": self.get_lot_size(ws_token),
            "candles": deduped,
            "cache_hit": False,
        }
        # Bounded cache eviction (drop oldest entries once max size exceeded)
        if len(self._candle_cache) >= self._candle_cache_max:
            oldest_key = min(self._candle_cache, key=lambda k: self._candle_cache[k][0])
            self._candle_cache.pop(oldest_key, None)
        self._candle_cache[cache_key] = (now_mono, result)
        return result

    def get_lot_size(self, identifier: str) -> int:
        """O(1) lookup for real contract lot size from pre-indexed INDstocks CSVs."""
        raw = str(identifier or "").strip().upper()
        if not raw:
            return 1
        bare = raw.split(":", 1)[1] if ":" in raw else raw

        if raw in self._lot_by_token:
            return self._lot_by_token[raw]
        if bare in self._lot_by_security_id:
            return self._lot_by_security_id[bare]
        if raw in self._lot_by_underlying:
            return self._lot_by_underlying[raw]

        defaults = {
            "NIFTY": 65,
            "NIFTY 50": 65,
            "BANKNIFTY": 30,
            "BANK NIFTY": 30,
            "FINNIFTY": 60,
            "MIDCPNIFTY": 120,
            "SENSEX": 20,
            "RELIANCE": 500,
            "CRUDEOIL": 100,
            "SILVER": 30,
            "GOLD": 1,
        }
        return defaults.get(raw, 1)

    def resolve_ws_token(self, symbol: str) -> str:
        """Resolve an underlying/stock symbol or canonical ID to its real INDstocks ws_token."""
        raw = str(symbol or "").strip().upper()
        if not raw:
            return ""
        if ":" in raw and raw.split(":", 1)[1].isdigit():
            return raw
        if raw in ("NIFTY", "NIFTY 50"):
            return "NIDX:40000001"
        if raw in ("BANKNIFTY", "BANK NIFTY", "NIFTY BANK"):
            m = self.search("BANK NIFTY", segment="index", limit=3)
            return m[0]["ws_token"] if m else "NIDX:40000003"
        if raw in ("FINNIFTY", "NIFTY FINANCIAL"):
            m = self.search("Nifty Financial", segment="index", limit=3)
            return m[0]["ws_token"] if m else "NIDX:40000100"
        if raw in ("MIDCPNIFTY", "NIFTY MIDCAP SELECT"):
            m = self.search("NIFTY MIDCAP SELECT", segment="index", limit=3)
            if m:
                return m[0]["ws_token"]
        if raw in ("SENSEX", "BSE SENSEX"):
            m = self.search("SENSEX", segment="index", limit=3)
            if m:
                return m[0]["ws_token"]
        if raw in ("CRUDEOIL", "CRUDE OIL", "GOLD", "GOLDM", "SILVER", "SILVERM"):
            comm = self.get_commodities("CRUDEOIL" if raw == "CRUDE OIL" else raw, limit_per_type=5)
            futs = comm.get("futures") or []
            if futs:
                return futs[0]["ws_token"]
        eq = self._equity_by_symbol.get(raw) or self._equity_by_symbol.get(f"{raw}-EQ")
        if eq:
            return eq["ws_token"]
        return raw

    def resolve_underlying_book_token(self, ws_token: str) -> dict[str, Any] | None:
        """For an option ws_token, return the paired underlying instrument that has a live 5L order book."""
        tok_u = str(ws_token or "").strip().upper()
        if not tok_u:
            return None
        rec = None
        for r in self._records:
            if r["ws_token"].upper() == tok_u:
                rec = r
                break
        if rec is None:
            return None
        inst_type = str(rec.get("instrument_type") or "").upper()
        opt_type = str(rec.get("option_type") or "").upper()
        if inst_type not in ("OPTIDX", "OPTSTK", "OPTFUT") and opt_type not in ("CE", "PE"):
            return None
        sym_u = str(rec.get("trading_symbol") or "").upper()
        und = sym_u.split("-", 1)[0].split(" ", 1)[0].strip()
        if not und:
            return None

        # Stock option -> use NSE cash equity order book (real 5L depth + volume)
        if inst_type == "OPTSTK":
            eq = self._equity_by_symbol.get(und) or self._equity_by_symbol.get(f"{und}-EQ")
            if eq:
                return {
                    "ws_token": eq["ws_token"],
                    "trading_symbol": eq["trading_symbol"],
                    "exchange": eq["exchange"],
                    "underlying": und,
                    "option_type": opt_type or None,
                    "kind": "equity",
                }

        # Index / MCX option -> spot index has no order book, so pair with nearest upcoming future
        today_iso = date.today().isoformat()
        target_fut = "FUTIDX" if inst_type == "OPTIDX" else "FUTCOM"
        candidates: list[tuple[str, dict[str, Any]]] = []
        prefix_dash = f"{und}-"
        prefix_sp = f"{und} "
        for r in self._records:
            if r["source"] not in ("fno", "mcx"):
                continue
            rs = r["trading_symbol"].upper()
            if not (rs.startswith(prefix_dash) or rs.startswith(prefix_sp)):
                continue
            if str(r.get("instrument_type") or "").upper() != target_fut:
                continue
            exp_raw = str(r.get("expiry") or "").strip()
            exp_iso = "9999-99-99"
            if exp_raw:
                tok = exp_raw.split()[0]
                try:
                    exp_iso = datetime.strptime(tok, "%m/%d/%Y").date().isoformat()
                except ValueError:
                    try:
                        exp_iso = date.fromisoformat(tok[:10]).isoformat()
                    except ValueError:
                        exp_iso = "9999-99-99"
            if exp_iso != "9999-99-99" and exp_iso < today_iso:
                continue
            candidates.append((exp_iso, r))
        if candidates:
            candidates.sort(key=lambda x: x[0])
            fut = candidates[0][1]
            return {
                "ws_token": fut["ws_token"],
                "trading_symbol": fut["trading_symbol"],
                "exchange": fut["exchange"],
                "underlying": und,
                "option_type": opt_type or None,
                "kind": "future",
            }
        return None

    def get_expiries(self, underlying: str) -> list[str]:
        """O(1) lookup for sorted upcoming expiry dates (YYYY-MM-DD)."""
        raw_u = str(underlying or "").strip().upper()
        if not raw_u:
            return []
        today_iso = date.today().isoformat()
        cached = self._expiries_by_underlying.get(raw_u) or []
        return [d for d in cached if d >= today_iso]

    def get_live_option_chain(
        self,
        underlying: str,
        expiry: str | None = None,
        strike_count: int = 8,
    ) -> dict[str, Any]:
        """Fetch live option chain with provider-sourced Greeks from INDstocks `/market/option-chain`."""
        token = self._token()
        if not token:
            return {"ok": False, "error": "INDSTOCKS_ACCESS_TOKEN not configured."}

        u = underlying.upper().strip()
        if u in ("NIFTY", "NIFTY 50"):
            exchange, segment, scrip_id, fno_prefix = "NSE", "INDEX", "40000001", "NIFTY-"
        elif u in ("BANKNIFTY", "BANK NIFTY", "NIFTY BANK"):
            matches = self.search("BANK NIFTY", segment="index", limit=3)
            scrip_id = matches[0]["security_id"] if matches else "40000003"
            exchange, segment, fno_prefix = "NSE", "INDEX", "BANKNIFTY-"
        elif u in ("FINNIFTY", "NIFTY FINANCIAL"):
            matches = self.search("Nifty Financial", segment="index", limit=3)
            scrip_id = matches[0]["security_id"] if matches else "40000100"
            exchange, segment, fno_prefix = "NSE", "INDEX", "FINNIFTY-"
        elif u == "CRUDE OIL" or any(c["symbol"] == u for c in self.list_commodity_underlyings()):
            base_sym = "CRUDEOIL" if u == "CRUDE OIL" else u
            comm = self.get_commodities(base_sym, limit_per_type=5)
            futs = comm.get("futures") or []
            if not futs:
                return {"ok": False, "error": f"No MCX underlying found for {u}."}
            exchange, segment, scrip_id, fno_prefix = "MCX", "COMMODITY", futs[0]["security_id"], f"{base_sym} "
        else:
            exact = self._equity_by_symbol.get(u) or self._equity_by_symbol.get(f"{u}-EQ")
            if exact:
                chosen = exact
            else:
                matches = self.search(u, segment="equity", limit=50)
                chosen = next((m for m in matches if m.get("exchange") == "NSE"), None) or (matches[0] if matches else None)
            if not chosen:
                return {"ok": False, "error": f"Underlying '{u}' not found in INDstocks instrument master."}
            exchange, segment, scrip_id, fno_prefix = "NSE", "EQUITY", chosen["security_id"], f"{u}-"

        def _norm_date(raw_exp: str | None) -> str:
            if not raw_exp or len(raw_exp) < 10:
                return "9999-99-99"
            dpart = raw_exp.split()[0]
            if "/" in dpart:
                parts = dpart.split("/")
                if len(parts) == 3 and len(parts[2]) == 4:
                    return f"{parts[2]}-{parts[0].zfill(2)}-{parts[1].zfill(2)}"
            return dpart

        # Find nearest expiry YYYY-MM-DD from cached F&O / MCX CSV if not supplied
        chosen_expiry = expiry
        if not chosen_expiry:
            today_iso = date.today().isoformat()
            exps: set[str] = set()
            for r in self._records:
                if (
                    r.get("source") in ("fno", "mcx")
                    and r.get("trading_symbol", "").upper().startswith(fno_prefix)
                    and str(r.get("option_type") or "").upper() in ("CE", "PE")
                ):
                    dpart = _norm_date(r.get("expiry"))
                    if dpart != "9999-99-99" and dpart >= today_iso:
                        exps.add(dpart)
            chosen_expiry = sorted(exps)[0] if exps else None

        if not chosen_expiry:
            return {"ok": False, "error": f"Could not resolve upcoming expiry for {u}."}

        # For MCX commodities, match the future from the SAME expiry month as the option expiry
        if segment == "COMMODITY":
            comm = self.get_commodities(u, limit_per_type=20)
            futs = sorted(comm.get("futures") or [], key=lambda f: _norm_date(f.get("expiry")))
            target_ym = chosen_expiry[:7]  # YYYY-MM
            matched_fut = next(
                (f for f in futs if _norm_date(f.get("expiry")).startswith(target_ym) and f.get("trading_symbol", "").upper().startswith(u + " ")),
                None,
            ) or next(
                (f for f in futs if _norm_date(f.get("expiry")).startswith(target_ym)),
                None,
            ) or (futs[0] if futs else None)
            if matched_fut:
                scrip_id = matched_fut["security_id"]

        url = (
            f"{self.api_base}/market/option-chain"
            f"?exchange={exchange}&segment={segment}&underlying-scrip={scrip_id}"
            f"&expiry={chosen_expiry}&strike_count={min(max(strike_count, 1), 50)}"
        )
        try:
            with httpx.Client(timeout=15.0) as client:
                resp = client.get(url, headers={"Authorization": token})
                if resp.status_code >= 400:
                    return {"ok": False, "error": f"HTTP {resp.status_code}: {resp.text[:250]}"}
                body = resp.json()
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

        if body.get("status") != "success":
            return {"ok": False, "error": str(body)[:250]}

        return {
            "ok": True,
            "source": "indstocks_option_chain",
            "underlying": u,
            "exchange": exchange,
            "expiry": chosen_expiry,
            "data": body.get("data") or {},
        }

    @staticmethod
    def _is_clean_search_record(r: dict[str, Any], seg_filter: str) -> bool:
        src = r.get("source", "")
        inst_type = str(r.get("instrument_type") or "").upper()
        sym = str(r.get("trading_symbol") or "").upper()
        name = str(r.get("name") or "").upper()

        # Always allow explicit index lookups (used internally by resolve_ws_token / option-chain)
        if seg_filter == "INDEX":
            return src == "index"

        # Default search: equity stocks, indices, and F&O / option / futures contracts only
        if src == "index":
            return True
        if src == "equity":
            # Exclude listed bonds, NCDs, G-Secs, SDL, T-Bills, and mutual funds bundled in equity CSV
            if not sym or sym[0].isdigit():
                return False
            noise_markers = ("%", "NCD", "BOND", "DEBENTURE", "MUTUAL FUND", "G-SEC", "GOI ", "T-BILL", "SDL", "SGB", "ETF-GS")
            if any(m in name for m in noise_markers):
                return False
            return True
        if src in ("fno", "mcx"):
            return inst_type in ("OPTIDX", "OPTSTK", "FUTIDX", "FUTSTK", "OPTFUT", "FUTCOM")
        return False

    def search(self, query: str, segment: str | None = None, limit: int = 25) -> list[dict[str, Any]]:
        q = query.upper().strip()
        q_compact = q.replace(" ", "").replace("-", "")
        q_tokens = [t for t in q.replace("-", " ").split() if t]
        seg_filter = (segment or "").upper().strip()

        def _exp_sort_key(rec: dict[str, Any]) -> str:
            exp = rec.get("expiry")
            if not exp:
                return "9999-99-99"
            tok = str(exp).split()[0]
            try:
                return datetime.strptime(tok, "%m/%d/%Y").date().isoformat()
            except ValueError:
                try:
                    return date.fromisoformat(tok[:10]).isoformat()
                except ValueError:
                    return "9999-99-99"

        if self._records:
            matches: list[dict[str, Any]] = []
            # Fast path: use 2-char prefix index bucket of first token when available
            bucket_key = q_tokens[0][:2] if q_tokens and len(q_tokens[0]) >= 2 else (q_compact[:2] if len(q_compact) >= 2 else "")
            if bucket_key and bucket_key in self._prefix_index:
                candidate_indices = self._prefix_index[bucket_key]
            else:
                candidate_indices = range(len(self._records))

            is_multi = len(q_tokens) > 1
            today_iso = date.today().isoformat()
            max_collect = limit * 25 if is_multi else limit * 3

            for i in candidate_indices:
                r = self._records[i]
                if not self._is_clean_search_record(r, seg_filter):
                    continue
                if seg_filter and seg_filter not in r["source"].upper() and seg_filter not in r["segment"].upper():
                    continue
                hay = self._search_hay[i] if i < len(self._search_hay) else f"{r['trading_symbol']} {r['name']} {r['ws_token']}".upper()
                if not q:
                    matched = True
                elif is_multi:
                    # Every keyword (index, strike, expiry, CE/PE) must appear in the searchable text
                    matched = all(tok in hay for tok in q_tokens)
                else:
                    matched = q in hay or (bool(q_compact) and q_compact in hay.replace(" ", "").replace("-", ""))
                if matched:
                    # Hide already-expired contracts when searching F&O/MCX by multi-token query
                    if is_multi and r["source"] in ("fno", "mcx"):
                        exp_iso = _exp_sort_key(r)
                        if exp_iso != "9999-99-99" and exp_iso < today_iso:
                            continue
                    matches.append(r)
                    if len(matches) >= max_collect:
                        break
            matches.sort(
                key=lambda x: (
                    0 if x["trading_symbol"].upper().replace(" ", "").replace("-", "") == q_compact else 1,
                    0 if x["trading_symbol"].upper().replace(" ", "").replace("-", "").startswith(q_tokens[0] if q_tokens else q_compact) else 1,
                    0 if (not is_multi and x["source"] in ("equity", "index")) else 1,
                    0 if x["exchange"] == "NSE" else 1,
                    _exp_sort_key(x) if x["source"] in ("fno", "mcx") else "",
                    str(x.get("option_type") or ""),
                    x["trading_symbol"],
                )
            )
            return matches[:limit]

        # Graceful fallback: built-in canonical InstrumentMaster
        master = get_default_instrument_master()
        items = master.search(query, exchange="NSE", limit=limit * 2)
        out: list[dict[str, Any]] = []
        for i in items:
            src = "index" if i.segment.value == "IDX" else ("fno" if i.segment.value == "FO" else "equity")
            if seg_filter and seg_filter != src.upper():
                continue
            token = i.provider_token_map.get("mock_primary", i.symbol)
            prefix = _ws_prefix(i.exchange.value, i.segment.value, i.instrument_type.value)
            out.append(
                {
                    "security_id": token,
                    "ws_token": f"{prefix}:{token}",
                    "exchange": i.exchange.value,
                    "segment": i.segment.value,
                    "source": src,
                    "instrument_type": i.instrument_type.value,
                    "trading_symbol": i.trading_symbol,
                    "name": i.name,
                    "expiry": i.expiry.isoformat() if i.expiry else None,
                    "strike": str(i.strike) if i.strike is not None else None,
                    "option_type": i.option_type.value if i.option_type else None,
                    "lot_size": i.lot_size,
                    "fallback_master": True,
                }
            )
            if len(out) >= limit:
                break
        return out

    def list_commodity_underlyings(self) -> list[dict[str, Any]]:
        """Dynamically list all MCX commodity underlyings present in the loaded instrument master."""
        counts: dict[str, int] = {}
        opt_flags: dict[str, bool] = {}
        lot_sizes: dict[str, int] = {}
        for r in self._records:
            if r.get("source") != "mcx" and r.get("exchange", "").upper() != "MCX":
                continue
            sym = str(r.get("trading_symbol") or "").upper().strip()
            if not sym:
                continue
            und = sym.split(" ", 1)[0].split("-", 1)[0]
            if not und:
                continue
            counts[und] = counts.get(und, 0) + 1
            if str(r.get("option_type") or "").upper() in ("CE", "PE"):
                opt_flags[und] = True
            ls = max(1, int(r.get("lot_size") or 1))
            if ls > 1 and und not in lot_sizes:
                lot_sizes[und] = ls
        return [
            {
                "symbol": sym,
                "count": cnt,
                "has_options": bool(opt_flags.get(sym, False)),
                "lot_size": lot_sizes.get(sym, 1),
            }
            for sym, cnt in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
        ]

    def get_commodities(
        self,
        underlying: str = "GOLD",
        month: str | None = None,
        limit_per_type: int = 30,
    ) -> dict[str, Any]:
        """Return MCX futures and options for any loaded MCX underlying (optionally filtered by YYYY-MM)."""
        u = underlying.upper().strip()
        if u == "CRUDE OIL":
            u = "CRUDEOIL"
        # Exact base-symbol prefix with trailing space so GOLD != GOLDM != GOLDGUINEA, etc.
        prefixes = (f"{u} ", f"{u}-")
        month_filter = (month or "").strip()

        def _to_iso(raw_exp: str | None) -> str:
            if not raw_exp or len(raw_exp) < 10:
                return ""
            dpart = raw_exp.split()[0]
            if "/" in dpart:
                parts = dpart.split("/")
                if len(parts) == 3 and len(parts[2]) == 4:
                    return f"{parts[2]}-{parts[0].zfill(2)}-{parts[1].zfill(2)}"
            return dpart

        mcx_records = [r for r in self._records if r.get("source") == "mcx" or r.get("exchange", "").upper() == "MCX"]
        if mcx_records:
            futures: list[dict[str, Any]] = []
            options: list[dict[str, Any]] = []
            months_set: set[str] = set()
            for r in mcx_records:
                sym = r.get("trading_symbol", "").upper()
                if not any(sym.startswith(p) for p in prefixes):
                    continue
                iso_d = _to_iso(r.get("expiry"))
                ym = iso_d[:7] if len(iso_d) >= 7 else ""
                if ym:
                    months_set.add(ym)
                if month_filter and ym != month_filter:
                    continue
                opt = (r.get("option_type") or "").upper()
                it = (r.get("instrument_type") or "").upper()
                if opt in ("CE", "PE") or "OPT" in it:
                    options.append(r)
                else:
                    futures.append(r)
            futures.sort(key=lambda r: (_to_iso(r.get("expiry")), r.get("trading_symbol") or ""))
            options.sort(
                key=lambda r: (
                    _to_iso(r.get("expiry")),
                    float(r.get("strike") or 0),
                    r.get("option_type") or "",
                )
            )
            return {
                "underlying": u,
                "month": month_filter or None,
                "available_months": sorted(months_set),
                "source": "indstocks_mcx_csv",
                "is_fallback": False,
                "futures": futures[:limit_per_type],
                "options": options[:limit_per_type],
                "total_mcx_cached": len(mcx_records),
            }

        # Graceful simulated fallback if MCX CSV hasn't been synced yet
        sim_specs = {
            "GOLD": ("GOLD", 100, 95500, 500, "2027-02-05"),
            "SILVER": ("SILVER", 30, 98200, 1000, "2027-03-05"),
            "CRUDEOIL": ("CRUDEOIL", 100, 6120, 100, "2027-01-19"),
            "CRUDE OIL": ("CRUDEOIL", 100, 6120, 100, "2027-01-19"),
        }
        sym, lot, atm, step, exp = sim_specs.get(u, ("GOLD", 100, 95500, 500, "2027-02-05"))
        futures = [
            {
                "security_id": f"SIM-{sym}-FUT1",
                "ws_token": f"MCX:SIM-{sym}-FUT1",
                "exchange": "MCX",
                "segment": "MCX",
                "source": "simulated_mcx",
                "instrument_type": "FUTCOM",
                "trading_symbol": f"{sym} {exp} FUT",
                "name": f"{sym} Near Month Future",
                "expiry": exp,
                "strike": None,
                "option_type": None,
                "lot_size": lot,
            }
        ]
        options = []
        for i in (-2, -1, 0, 1, 2):
            strike = atm + i * step
            for opt in ("CE", "PE"):
                options.append(
                    {
                        "security_id": f"SIM-{sym}-{strike}-{opt}",
                        "ws_token": f"MCX:SIM-{sym}-{strike}-{opt}",
                        "exchange": "MCX",
                        "segment": "MCX",
                        "source": "simulated_mcx",
                        "instrument_type": "OPTFUT",
                        "trading_symbol": f"{sym} {exp} {strike} {opt}",
                        "name": f"{sym} {strike} {opt}",
                        "expiry": exp,
                        "strike": str(strike),
                        "option_type": opt,
                        "lot_size": lot,
                    }
                )
        return {
            "underlying": sym,
            "source": "simulated_mcx",
            "is_fallback": True,
            "futures": futures,
            "options": options,
            "total_mcx_cached": 0,
        }


@lru_cache(maxsize=1)
def get_indstocks_store() -> INDstocksInstrumentStore:
    return INDstocksInstrumentStore()


_SIM_BASE: dict[str, float] = {
    "NSE:2885": 1284.60,
    "NSE:11536": 4142.30,
    "NSE:1594": 1894.15,
    "NSE:1333": 1762.80,
    "NSE:4963": 1296.40,
    "NSE:3045": 814.55,
    "NSE:3456": 768.20,
    "NIDX:26000": 24218.50,
    "NIDX:26009": 51842.75,
    "NIDX:26037": 23690.10,
}


async def stream_simulated_ticks(ws_tokens: set[str], send_json) -> None:
    """Emit clearly-labeled simulated ticks when INDSTOCKS_ACCESS_TOKEN is unset."""
    prices = {t: _SIM_BASE.get(t, 500.0 + (hash(t) % 1000)) for t in ws_tokens}
    while True:
        await asyncio.sleep(1.5)
        now = datetime.now(timezone.utc).isoformat()
        for t in list(ws_tokens):
            base = prices.get(t, _SIM_BASE.get(t, 250.0))
            delta = base * random.uniform(-0.0012, 0.0012)
            ltp = round(max(base + delta, 0.05), 2)
            prices[t] = ltp
            spread = round(max(ltp * 0.0003, 0.05), 2)
            await send_json(
                {
                    "type": "tick",
                    "source": "simulated_stream",
                    "freshness": "delayed",
                    "instrument": t,
                    "ltp": ltp,
                    "bid": round(ltp - spread, 2),
                    "ask": round(ltp + spread, 2),
                    "volume": random.randint(1000, 95000),
                    "timestamp": now,
                }
            )


class INDstocksWSHub:
    """Singleton upstream WebSocket pool with reference-counted subscriptions & fan-out.

    - Maintains ONE persistent connection to wss://ws-prices.indstocks.com/api/v1/ws/prices
      shared across all browser tabs/clients.
    - Tracks ref-counted subscriptions keyed by (ws_token, mode, level):
      * subscribes upstream only when refcount transitions 0 -> 1
      * unsubscribes upstream only when refcount transitions 1 -> 0
    - Replays last cached tick/depth immediately to newly subscribed clients.
    - Auto-reconnects with exponential backoff and re-subscribes all active keys.
    - Exposes stats() for observability (active clients, active keys, reconnect count).
    """

    def __init__(self) -> None:
        self._clients: set[Any] = set()
        self._client_subs: dict[Any, set[tuple[str, str, int]]] = {}
        self._subscribers: dict[tuple[str, str, int], set[Any]] = {}
        self._last_tick: dict[str, dict[str, Any]] = {}
        self._last_depth: dict[str, dict[str, Any]] = {}
        self._on_tick_cb: Any = None
        self._upstream: Any = None
        self._runner_task: asyncio.Task | None = None
        self._lock: asyncio.Lock | None = None
        self._connected = False
        self._reconnects = 0
        self._last_error: str | None = None
        self._paused = False

    def set_tick_callback(self, cb: Any) -> None:
        self._on_tick_cb = cb

    def _ensure_lock(self) -> asyncio.Lock:
        if self._lock is None:
            self._lock = asyncio.Lock()
        return self._lock

    def stats(self) -> dict[str, Any]:
        return {
            "upstream_connected": self._connected,
            "connected_clients": len(self._clients),
            "active_subscriptions": len(self._subscribers),
            "subscriptions": [
                {"token": tok, "mode": mode, "level": lvl, "refcount": len(cs)}
                for (tok, mode, lvl), cs in self._subscribers.items()
            ],
            "reconnect_count": self._reconnects,
            "last_error": self._last_error,
            "paused": self._paused,
            "cached_ticks": len(self._last_tick),
            "cached_depths": len(self._last_depth),
        }

    async def disconnect_all(self) -> None:
        """Close the upstream WebSocket and stop reconnecting until a new client/token resumes it."""
        async with self._ensure_lock():
            self._paused = True
            self._connected = False
            ws = self._upstream
            self._upstream = None
            task = self._runner_task
            self._runner_task = None
            clients = list(self._clients)
        if ws is not None:
            try:
                await ws.close()
            except Exception:
                pass
        if task is not None and not task.done():
            task.cancel()
        for c in clients:
            try:
                await c.send_json({"type": "status", "source": "indstocks_ws", "connected": False, "paused": True})
            except Exception:
                pass

    def reset_for_new_token(self) -> None:
        self._paused = False
        self._last_error = None
        if self._runner_task is not None and not self._runner_task.done():
            self._runner_task.cancel()
            self._runner_task = None
        self._connected = False
        self._upstream = None

    async def _broadcast_error(self, message: str, code: str = "ws_error") -> None:
        self._last_error = message
        payload = {"type": "error", "source": "indstocks_ws", "code": code, "message": message}
        for c in list(self._clients):
            try:
                await c.send_json(payload)
            except Exception:
                pass

    async def register_client(self, client_ws: Any, ws_url: str, access_token: str) -> None:
        async with self._ensure_lock():
            self._paused = False
            self._clients.add(client_ws)
            self._client_subs[client_ws] = set()
            if self._runner_task is None or self._runner_task.done():
                self._runner_task = asyncio.create_task(self._run_upstream(ws_url, access_token))

        await client_ws.send_json(
            {
                "type": "status",
                "source": "indstocks_ws",
                "freshness": "live",
                "connected": True,
                "pooled": True,
                "url": ws_url,
            }
        )

    async def unregister_client(self, client_ws: Any) -> None:
        to_unsub: list[tuple[str, str, int]] = []
        async with self._ensure_lock():
            keys = list(self._client_subs.pop(client_ws, set()))
            self._clients.discard(client_ws)
            for key in keys:
                subs = self._subscribers.get(key)
                if subs is not None:
                    subs.discard(client_ws)
                    if not subs:
                        del self._subscribers[key]
                        to_unsub.append(key)

        for tok, mode, lvl in to_unsub:
            await self._send_upstream("unsubscribe", tok, mode, lvl)

    async def subscribe(self, client_ws: Any, tokens: list[str], mode: str = "full", level: int = 0) -> None:
        to_sub: list[tuple[str, str, int]] = []
        replays: list[dict[str, Any]] = []
        async with self._ensure_lock():
            csubs = self._client_subs.setdefault(client_ws, set())
            for raw_tok in tokens:
                tok = str(raw_tok).strip()
                if not tok:
                    continue
                is_idx = tok.upper().startswith(("NIDX:", "BIDX:"))
                eff_mode = "quote" if (is_idx and mode in ("ltp", "full", "depth")) else mode
                eff_level = level if eff_mode == "depth" else 0
                if eff_mode == "depth" and eff_level <= 0:
                    eff_level = 5
                key = (tok, eff_mode, eff_level)
                csubs.add(key)
                subs = self._subscribers.setdefault(key, set())
                if len(subs) == 0:
                    to_sub.append(key)
                subs.add(client_ws)

                bare = tok.split(":", 1)[1] if ":" in tok else tok
                if eff_mode == "depth" and bare in self._last_depth:
                    replays.append(self._last_depth[bare])
                elif eff_mode != "depth" and bare in self._last_tick:
                    replays.append(self._last_tick[bare])

        for msg in replays:
            try:
                await client_ws.send_json(msg)
            except Exception:
                pass
        for tok, eff_mode, eff_level in to_sub:
            await self._send_upstream("subscribe", tok, eff_mode, eff_level)

    async def unsubscribe(self, client_ws: Any, tokens: list[str]) -> None:
        to_unsub: list[tuple[str, str, int]] = []
        tok_set = {str(t).strip() for t in tokens if t}
        async with self._ensure_lock():
            csubs = self._client_subs.get(client_ws, set())
            matching = [k for k in list(csubs) if k[0] in tok_set]
            for key in matching:
                csubs.discard(key)
                subs = self._subscribers.get(key)
                if subs is not None:
                    subs.discard(client_ws)
                    if not subs:
                        del self._subscribers[key]
                        to_unsub.append(key)

        for tok, mode, lvl in to_unsub:
            await self._send_upstream("unsubscribe", tok, mode, lvl)

    async def _send_upstream(self, action: str, tok: str, mode: str, level: int) -> None:
        ws = self._upstream
        if ws is None or not self._connected:
            return
        payload: dict[str, Any] = {"action": action, "mode": mode, "instruments": [tok]}
        if mode == "depth" and level > 0:
            payload["level"] = level
        try:
            await ws.send(json.dumps(payload))
        except Exception:
            pass

    async def _broadcast(self, bare_id: str, msg: dict[str, Any]) -> None:
        dead: list[Any] = []
        targets: set[Any] = set()
        msg_mode = msg.get("mode")
        for (tok, mode, _lvl), subs in list(self._subscribers.items()):
            tok_bare = tok.split(":", 1)[1] if ":" in tok else tok
            if tok_bare == bare_id:
                if msg_mode == "depth" and mode != "depth":
                    continue
                if msg_mode != "depth" and mode == "depth":
                    continue
                targets.update(subs)
        for ws in targets:
            try:
                await ws.send_json(msg)
            except Exception:
                dead.append(ws)
        for ws in dead:
            await self.unregister_client(ws)

    async def _run_upstream(self, ws_url: str, access_token: str) -> None:
        import websockets  # type: ignore[import-not-found]

        backoff = 1.0
        while not self._paused:
            if not self._clients:
                await asyncio.sleep(3.0)
                if not self._clients or self._paused:
                    self._connected = False
                    self._upstream = None
                    return
            try:
                async with websockets.connect(
                    ws_url,
                    additional_headers={"Authorization": access_token},
                    ping_interval=15,
                    ping_timeout=15,
                ) as upstream:
                    self._upstream = upstream
                    self._connected = True
                    self._last_error = None
                    backoff = 1.0

                    # Re-subscribe all active ref-counted keys
                    for tok, mode, lvl in list(self._subscribers.keys()):
                        await self._send_upstream("subscribe", tok, mode, lvl)

                    async for raw in upstream:
                        if not self._clients:
                            break
                        try:
                            parsed = json.loads(raw) if isinstance(raw, str) else json.loads(raw.decode("utf-8"))
                            if isinstance(parsed, str):
                                parsed = json.loads(parsed)
                        except Exception:
                            continue
                        if not isinstance(parsed, dict):
                            continue
                        d = parsed.get("data") if isinstance(parsed.get("data"), dict) else {}
                        bare_id = str(parsed.get("instrument", ""))
                        msg_mode = parsed.get("mode")
                        normalized = {
                            "type": "tick",
                            "source": "indstocks_ws",
                            "freshness": "live",
                            "mode": msg_mode,
                            "instrument": bare_id,
                            "ltp": d.get("ltp") if d.get("ltp") is not None else d.get("close"),
                            "bid": d.get("bid_price"),
                            "ask": d.get("ask_price"),
                            "volume": d.get("volume"),
                            "oi": d.get("oi"),
                            "timestamp": parsed.get("timestamp") or datetime.now(timezone.utc).isoformat(),
                            "payload": parsed,
                        }
                        if bare_id:
                            if msg_mode == "depth":
                                self._last_depth[bare_id] = normalized
                            else:
                                self._last_tick[bare_id] = normalized
                                if self._on_tick_cb is not None:
                                    try:
                                        self._on_tick_cb(normalized)
                                    except Exception:
                                        pass
                            await self._broadcast(bare_id, normalized)
            except asyncio.CancelledError:
                self._connected = False
                self._upstream = None
                return
            except Exception as exc:
                self._connected = False
                self._upstream = None
                self._reconnects += 1
                err_str = str(exc)
                if any(code in err_str for code in ("401", "403", "513")):
                    await self._broadcast_error(
                        f"INDstocks WebSocket rejected ({err_str}). Enter a fresh Access Token or generate one via Client ID, MPIN & TOTP in Connections.",
                        code="auth_error",
                    )
                else:
                    await self._broadcast_error(
                        f"Live WebSocket disconnected: {err_str}",
                        code="ws_disconnected",
                    )
                if not self._clients or self._paused:
                    return
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2.0, 15.0)
            finally:
                self._connected = False
                self._upstream = None


@lru_cache(maxsize=1)
def get_indstocks_ws_hub() -> INDstocksWSHub:
    return INDstocksWSHub()


async def relay_indstocks_ws(
    client_ws,
    ws_url: str,
    access_token: str,
) -> None:
    """Proxy live ticks between INDstocks WebSocket and the browser client."""
    import websockets  # type: ignore[import-not-found]

    extra_headers = {"Authorization": access_token}
    async with websockets.connect(
        ws_url,
        additional_headers=extra_headers,
        ping_interval=15,
        ping_timeout=15,
    ) as upstream:
        await client_ws.send_json(
            {
                "type": "status",
                "source": "indstocks_ws",
                "freshness": "live",
                "connected": True,
                "url": ws_url,
            }
        )

        async def _from_client():
            while True:
                msg = await client_ws.receive_text()
                await upstream.send(msg)

        async def _from_upstream():
            async for raw in upstream:
                try:
                    parsed = json.loads(raw) if isinstance(raw, str) else json.loads(raw.decode("utf-8"))
                    # INDstocks sometimes sends a double-encoded JSON string
                    if isinstance(parsed, str):
                        parsed = json.loads(parsed)
                except Exception:
                    parsed = {"raw": str(raw)}
                # Normalize official INDstocks payload:
                # {"mode": "full"|"ltp"|"quote"|"depth", "instrument": "2885", "timestamp": ..., "data": {...}}
                d = parsed.get("data") if isinstance(parsed, dict) and isinstance(parsed.get("data"), dict) else {}
                bare_id = str(parsed.get("instrument", "")) if isinstance(parsed, dict) else ""
                await client_ws.send_json(
                    {
                        "type": "tick",
                        "source": "indstocks_ws",
                        "freshness": "live",
                        "mode": parsed.get("mode") if isinstance(parsed, dict) else None,
                        "instrument": bare_id,
                        "ltp": d.get("ltp"),
                        "bid": d.get("bid_price"),
                        "ask": d.get("ask_price"),
                        "volume": d.get("volume"),
                        "oi": d.get("oi"),
                        "timestamp": parsed.get("timestamp") if isinstance(parsed, dict) else datetime.now(timezone.utc).isoformat(),
                        "payload": parsed,
                    }
                )

        await asyncio.gather(_from_client(), _from_upstream())
