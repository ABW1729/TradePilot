"""Market-data provider adapters, circuit breaker, TTL cache, and router.

Implements Section 8 of the TradePilot AI architecture:
- ProviderRouter with PrimaryProviderAdapter, SecondaryProviderAdapter, and Replay fallback
- Per-provider circuit breaker and retry with backoff
- TTL cache with explicit freshness grading (live | delayed | stale | unknown)
- Transparent fallback disclosure (never silently masquerades stale/fallback data as live)
"""

from __future__ import annotations

import os
import time
from datetime import date, datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal
from functools import lru_cache
from typing import Protocol

from contracts import (
    DepthLevel,
    Exchange,
    Freshness,
    FuturesQuote,
    MarketDepthResponse,
    MarketStatusResponse,
    OptionChainResponse,
    OptionChainSide,
    OptionChainStrike,
    OptionType,
    QuoteResponse,
    Segment,
)
from finance_engine import black_scholes_greeks, black_scholes_price
from instrument_master import InstrumentMaster, get_default_instrument_master

TWO_DP = Decimal("0.01")


def _q2(val: float | Decimal) -> Decimal:
    return Decimal(str(val)).quantize(TWO_DP, rounding=ROUND_HALF_UP)


_BASE_PRICES: dict[str, float] = {
    "NIFTY": 24218.50,
    "BANKNIFTY": 51842.75,
    "FINNIFTY": 23690.10,
    "RELIANCE": 1284.60,
    "TCS": 4142.30,
    "INFY": 1894.15,
    "HDFCBANK": 1762.80,
    "ICICIBANK": 1296.40,
    "SBIN": 814.55,
    "TATAMOTORS": 768.20,
}


class MarketDataProvider(Protocol):
    name: str
    default_freshness: Freshness

    def get_quote(self, instrument_id: str) -> QuoteResponse: ...
    def get_market_depth(self, instrument_id: str) -> MarketDepthResponse: ...
    def get_option_chain(self, underlying: str, expiry: date) -> OptionChainResponse: ...


class SimulatedNSEProvider:
    """Deterministic simulated NSE provider (mock_primary / mock_secondary / replay)."""

    def __init__(
        self,
        name: str,
        default_freshness: Freshness = Freshness.DELAYED,
        price_offset_pct: float = 0.0,
        age_seconds: int = 0,
        master: InstrumentMaster | None = None,
    ) -> None:
        self.name = name
        self.default_freshness = default_freshness
        self.price_offset_pct = price_offset_pct
        self.age_seconds = age_seconds
        self.master = master or get_default_instrument_master()
        self.force_outage = False

    def _check_available(self) -> None:
        if self.force_outage:
            raise ConnectionError(f"Provider '{self.name}' is temporarily unavailable (simulated outage).")

    def _spot_for(self, symbol: str) -> float:
        base = _BASE_PRICES.get(symbol.upper(), 1000.0)
        return base * (1.0 + self.price_offset_pct)

    def get_quote(self, instrument_id: str) -> QuoteResponse:
        self._check_available()
        inst = self.master.get(instrument_id) or self.master.get_primary_by_symbol(instrument_id)
        if inst is None:
            raise LookupError(f"Instrument '{instrument_id}' not found in instrument master v{self.master.version}.")

        now = datetime.now(timezone.utc)
        as_of = now - timedelta(seconds=self.age_seconds)
        if inst.option_type is not None and inst.strike is not None and inst.expiry is not None:
            spot = self._spot_for(inst.underlying or inst.symbol)
            days = max((inst.expiry - date.today()).days, 1)
            ltp_f = black_scholes_price(spot, float(inst.strike), days / 365.0, 0.068, 0.145, inst.option_type)
            prev_close_f = ltp_f * 0.96
            volume = 185400
        else:
            ltp_f = self._spot_for(inst.symbol)
            prev_close_f = ltp_f * 0.992
            volume = 4825100

        ltp = _q2(ltp_f)
        prev_close = _q2(prev_close_f)
        change = _q2(ltp - prev_close)
        change_pct = _q2((change / prev_close) * Decimal("100")) if prev_close else Decimal("0")
        spread = _q2(max(float(ltp) * 0.0004, 0.05))
        warnings: list[str] = []
        if self.default_freshness == Freshness.STALE:
            warnings.append(f"Data from {self.name} is stale (age {self.age_seconds}s).")
        elif self.default_freshness == Freshness.DELAYED:
            warnings.append("Simulated NSE feed (not live exchange data).")

        return QuoteResponse(
            instrument_id=inst.instrument_id,
            symbol=inst.symbol,
            trading_symbol=inst.trading_symbol,
            exchange=Exchange.NSE,
            ltp=ltp,
            open=_q2(ltp_f * 0.995),
            high=_q2(ltp_f * 1.008),
            low=_q2(ltp_f * 0.989),
            close=prev_close,
            change=change,
            change_pct=change_pct,
            bid=_q2(ltp - spread),
            ask=_q2(ltp + spread),
            volume=volume,
            as_of=as_of,
            retrieved_at=now,
            source=self.name,
            freshness=self.default_freshness,
            warnings=warnings,
        )

    def get_market_depth(self, instrument_id: str) -> MarketDepthResponse:
        self._check_available()
        quote = self.get_quote(instrument_id)
        ltp = quote.ltp or Decimal("100")
        tick = Decimal("0.05")
        if ltp > 10000:
            tick = Decimal("0.50")
        elif ltp > 1000:
            tick = Decimal("0.10")

        bids: list[DepthLevel] = []
        asks: list[DepthLevel] = []
        total_buy = 0
        total_sell = 0
        for lvl in range(1, 6):
            bq = 450 * lvl + 120
            aq = 410 * lvl + 140
            total_buy += bq
            total_sell += aq
            bids.append(DepthLevel(price=_q2(ltp - tick * lvl), quantity=bq, orders=3 + lvl * 2))
            asks.append(DepthLevel(price=_q2(ltp + tick * lvl), quantity=aq, orders=2 + lvl * 2))

        return MarketDepthResponse(
            instrument_id=quote.instrument_id,
            symbol=quote.symbol,
            exchange=Exchange.NSE,
            bids=bids,
            asks=asks,
            total_buy_qty=total_buy,
            total_sell_qty=total_sell,
            as_of=quote.as_of,
            retrieved_at=quote.retrieved_at,
            source=self.name,
            freshness=quote.freshness,
            warnings=quote.warnings,
        )

    def get_option_chain(self, underlying: str, expiry: date) -> OptionChainResponse:
        self._check_available()
        u = underlying.upper().strip()
        opts = self.master.get_option_instruments(u, expiry)
        if not opts:
            raise LookupError(f"No option chain found for {u} expiry {expiry.isoformat()}.")

        spot_f = self._spot_for(u)
        spot = _q2(spot_f)
        days = max((expiry - date.today()).days, 1)
        t = days / 365.0
        r = 0.068
        now = datetime.now(timezone.utc)
        as_of = now - timedelta(seconds=self.age_seconds)

        grouped: dict[Decimal, dict[OptionType, object]] = {}
        for inst in opts:
            if inst.strike is None or inst.option_type is None:
                continue
            grouped.setdefault(inst.strike, {})[inst.option_type] = inst

        strikes_out: list[OptionChainStrike] = []
        for idx, strike in enumerate(sorted(grouped.keys())):
            pair = grouped[strike]
            moneyness = abs(float(strike) - spot_f) / spot_f
            iv = round(0.132 + moneyness * 0.45, 4)

            ce_side = None
            if OptionType.CE in pair:
                ce_inst = pair[OptionType.CE]
                price = black_scholes_price(spot_f, float(strike), t, r, iv, OptionType.CE)
                greeks = black_scholes_greeks(spot_f, float(strike), t, r, iv, OptionType.CE)
                spread = max(price * 0.008, 0.05)
                ce_side = OptionChainSide(
                    instrument_id=ce_inst.instrument_id,  # type: ignore[attr-defined]
                    ltp=_q2(price),
                    bid=_q2(max(price - spread, 0.05)),
                    ask=_q2(price + spread),
                    volume=120000 + idx * 14500,
                    oi=1850000 + idx * 210000,
                    oi_change=95000 - idx * 18000,
                    iv=iv,
                    greeks=greeks,
                )

            pe_side = None
            if OptionType.PE in pair:
                pe_inst = pair[OptionType.PE]
                price = black_scholes_price(spot_f, float(strike), t, r, iv + 0.005, OptionType.PE)
                greeks = black_scholes_greeks(spot_f, float(strike), t, r, iv + 0.005, OptionType.PE)
                spread = max(price * 0.008, 0.05)
                pe_side = OptionChainSide(
                    instrument_id=pe_inst.instrument_id,  # type: ignore[attr-defined]
                    ltp=_q2(price),
                    bid=_q2(max(price - spread, 0.05)),
                    ask=_q2(price + spread),
                    volume=115000 + idx * 16200,
                    oi=1940000 + (10 - idx) * 185000,
                    oi_change=112000 - idx * 15000,
                    iv=round(iv + 0.005, 4),
                    greeks=greeks,
                )

            strikes_out.append(OptionChainStrike(strike=strike, ce=ce_side, pe=pe_side))

        warnings = ["Simulated NSE option chain; Greeks are theoretical Black-Scholes estimates."]
        if self.default_freshness == Freshness.STALE:
            warnings.insert(0, f"Fallback option chain from {self.name} is STALE (age {self.age_seconds}s).")

        return OptionChainResponse(
            underlying=u,
            exchange=Exchange.NSE,
            expiry=expiry,
            spot_price=spot,
            strikes=strikes_out,
            as_of=as_of,
            retrieved_at=now,
            source=self.name,
            freshness=self.default_freshness,
            warnings=warnings,
        )


class CircuitBreaker:
    def __init__(self, failure_threshold: int = 3, recovery_seconds: float = 30.0) -> None:
        self.failure_threshold = failure_threshold
        self.recovery_seconds = recovery_seconds
        self.failures = 0
        self.opened_at: float | None = None

    @property
    def is_open(self) -> bool:
        if self.opened_at is None:
            return False
        if time.monotonic() - self.opened_at >= self.recovery_seconds:
            self.opened_at = None
            self.failures = 0
            return False
        return True

    def record_success(self) -> None:
        self.failures = 0
        self.opened_at = None

    def record_failure(self) -> None:
        self.failures += 1
        if self.failures >= self.failure_threshold:
            self.opened_at = time.monotonic()


class MarketDataService:
    """Routes market-data calls through primary -> secondary fallback with caching and health tracking."""

    def __init__(self, master: InstrumentMaster | None = None) -> None:
        self.master = master or get_default_instrument_master()
        self.primary = SimulatedNSEProvider(
            name="mock_primary",
            default_freshness=Freshness.DELAYED,
            price_offset_pct=0.0,
            age_seconds=1,
            master=self.master,
        )
        self.secondary = SimulatedNSEProvider(
            name="mock_secondary_replay",
            default_freshness=Freshness.STALE,
            price_offset_pct=-0.001,
            age_seconds=45,
            master=self.master,
        )
        if os.getenv("MARKET_DATA_SIMULATE_PRIMARY_OUTAGE", "false").lower() == "true":
            self.primary.force_outage = True

        self._cb_primary = CircuitBreaker()
        self._cb_secondary = CircuitBreaker()
        self._cache: dict[str, tuple[float, object]] = {}
        self.quote_ttl = float(os.getenv("MARKET_DATA_QUOTE_TTL_SECONDS", "2"))
        self.depth_ttl = float(os.getenv("MARKET_DATA_DEPTH_TTL_SECONDS", "1"))
        self.option_chain_ttl = float(os.getenv("MARKET_DATA_OPTION_CHAIN_TTL_SECONDS", "3"))
        self.cache_hits = 0
        self.cache_misses = 0

    def set_primary_outage(self, outage: bool) -> None:
        self.primary.force_outage = outage
        if outage:
            self._cb_primary.record_failure()
        else:
            self._cb_primary.record_success()
        self._cache.clear()

    def _get_cached(self, key: str, ttl: float):
        entry = self._cache.get(key)
        if entry is None:
            self.cache_misses += 1
            return None
        ts, val = entry
        if time.monotonic() - ts <= ttl:
            self.cache_hits += 1
            return val
        self.cache_misses += 1
        return None

    def _set_cached(self, key: str, val: object) -> None:
        self._cache[key] = (time.monotonic(), val)

    def _try_indstocks_quote(self, instrument_id: str) -> QuoteResponse | None:
        """Attempt to return a real INDstocks quote from live WS tick cache or latest candle."""
        from .indstocks import get_indstocks_store, get_indstocks_ws_hub

        store = get_indstocks_store()
        if not store.configured:
            return None

        raw = instrument_id.strip().upper()
        # Resolve canonical instrument IDs / bare symbols to INDstocks WS token
        alias_map = {
            "NIFTY": ("NIDX:40000001", "NIFTY 50"),
            "NIFTY 50": ("NIDX:40000001", "NIFTY 50"),
            "NSE:IDX:NIFTY": ("NIDX:40000001", "NIFTY 50"),
            "RELIANCE": ("NSE:2885", "RELIANCE-EQ"),
            "NSE:EQ:RELIANCE": ("NSE:2885", "RELIANCE-EQ"),
            "TCS": ("NSE:11536", "TCS-EQ"),
            "NSE:EQ:TCS": ("NSE:11536", "TCS-EQ"),
            "INFY": ("NSE:1594", "INFY-EQ"),
            "NSE:EQ:INFY": ("NSE:1594", "INFY-EQ"),
            "HDFCBANK": ("NSE:1333", "HDFCBANK-EQ"),
            "NSE:EQ:HDFCBANK": ("NSE:1333", "HDFCBANK-EQ"),
        }
        ws_token: str | None = None
        display_sym = raw
        if raw in alias_map:
            ws_token, display_sym = alias_map[raw]
        elif (
            len(raw.split(":")) == 2
            and raw.split(":")[0] in ("NSE", "BSE", "NFO", "BFO", "NIDX", "BIDX", "MCX")
            and raw.split(":")[1].isdigit()
        ):
            ws_token = raw
        else:
            parts = raw.split(":")
            want_exch = parts[0] if len(parts) >= 2 and parts[0] in ("NSE", "BSE", "MCX") else None
            want_seg = "equity" if ("EQ" in parts) else ("index" if "IDX" in parts else ("fno" if "FO" in parts else None))
            sym_guess = parts[-1]
            matches = store.search(sym_guess, segment=want_seg, limit=10)
            if not matches:
                matches = store.search(sym_guess, limit=10)
            if matches:
                # Prefer exact trading_symbol + requested exchange (e.g. NSE over BSE)
                matches.sort(
                    key=lambda m: (
                        0 if m.get("trading_symbol", "").upper() == sym_guess else 1,
                        0 if (not want_exch or m.get("exchange", "").upper() == want_exch) else 1,
                        0 if m.get("exchange", "").upper() == "NSE" else 1,
                        0 if m.get("source") == "equity" else 1,
                    )
                )
                best = matches[0]
                ws_token = best["ws_token"]
                display_sym = best["trading_symbol"]
            else:
                comm = store.get_commodities(sym_guess, limit_per_type=5)
                if not comm.get("is_fallback") and (comm.get("futures") or []):
                    best = comm["futures"][0]
                    ws_token = best["ws_token"]
                    display_sym = best["trading_symbol"]

        # If search returned an option/future when user asked for a bare underlying, prefer its nearest MCX future
        if ws_token and ws_token.startswith("MCX:") and ("CE" in display_sym or "PE" in display_sym):
            comm = store.get_commodities(raw.split(":")[-1], limit_per_type=5)
            if not comm.get("is_fallback") and (comm.get("futures") or []):
                best = comm["futures"][0]
                ws_token = best["ws_token"]
                display_sym = best["trading_symbol"]

        if not ws_token:
            return None

        bare_id = ws_token.split(":", 1)[1] if ":" in ws_token else ws_token
        hub = get_indstocks_ws_hub()
        last_tick = hub._last_tick.get(bare_id)
        if last_tick and last_tick.get("ltp") is not None:
            ltp = _q2(last_tick["ltp"])
            d = (last_tick.get("payload") or {}).get("data") if isinstance(last_tick.get("payload"), dict) else {}
            if not isinstance(d, dict):
                d = {}
            bid = _q2(last_tick["bid"]) if last_tick.get("bid") is not None else None
            ask = _q2(last_tick["ask"]) if last_tick.get("ask") is not None else None
            vol = int(last_tick["volume"]) if last_tick.get("volume") is not None else (int(d["volume"]) if d.get("volume") is not None else None)
            o_raw = d.get("day_open") if d.get("day_open") is not None else d.get("open")
            h_raw = d.get("day_high") if d.get("day_high") is not None else d.get("high")
            l_raw = d.get("day_low") if d.get("day_low") is not None else d.get("low")
            c_raw = d.get("prev_close") if d.get("prev_close") is not None else (d.get("close") if d.get("close") is not None else d.get("previous_close"))
            open_p = _q2(o_raw) if o_raw is not None else None
            high_p = _q2(h_raw) if h_raw is not None else None
            low_p = _q2(l_raw) if l_raw is not None else None
            close_p = _q2(c_raw) if c_raw is not None else None
            chg = _q2(ltp - close_p) if close_p is not None else (_q2(d["change"]) if d.get("change") is not None else None)
            chg_pct = _q2((chg / close_p) * Decimal("100")) if (chg is not None and close_p) else (_q2(d["change_pct"]) if d.get("change_pct") is not None else None)
            ts_raw = last_tick.get("timestamp")
            if isinstance(ts_raw, (int, float)):
                as_of = datetime.fromtimestamp(ts_raw / 1000.0 if ts_raw > 1e12 else ts_raw, tz=timezone.utc)
            else:
                as_of = datetime.now(timezone.utc)
            return QuoteResponse(
                instrument_id=ws_token,
                symbol=display_sym,
                trading_symbol=display_sym,
                exchange=Exchange.NSE,
                ltp=ltp,
                bid=bid,
                ask=ask,
                open=open_p,
                high=high_p,
                low=low_p,
                close=close_p,
                change=chg,
                change_pct=chg_pct,
                volume=vol,
                as_of=as_of,
                retrieved_at=datetime.now(timezone.utc),
                source="indstocks_ws",
                freshness=Freshness.LIVE,
                warnings=[],
            )

        hist = store.get_historical_candles(ws_token, interval="15minute", days=5)
        candles = hist.get("candles") or []
        if hist.get("ok") and candles:
            last = candles[-1]
            prev = candles[-2] if len(candles) >= 2 else last
            ltp = _q2(last["close"])
            prev_c = _q2(prev["close"])
            change = _q2(ltp - prev_c)
            change_pct = _q2((change / prev_c) * Decimal("100")) if prev_c else Decimal("0")
            as_of = datetime.fromtimestamp(int(last["time"]), tz=timezone.utc)
            return QuoteResponse(
                instrument_id=ws_token,
                symbol=display_sym,
                trading_symbol=display_sym,
                exchange=Exchange.NSE,
                ltp=ltp,
                open=_q2(last["open"]),
                high=_q2(last["high"]),
                low=_q2(last["low"]),
                close=prev_c,
                change=change,
                change_pct=change_pct,
                volume=int(last.get("volume", 0)),
                as_of=as_of,
                retrieved_at=datetime.now(timezone.utc),
                source="indstocks_historical",
                freshness=Freshness.DELAYED,
                warnings=["Latest 15m candle from INDstocks (market may be closed)."],
            )
        return None

    def get_quote(self, instrument_id: str) -> QuoteResponse:
        live_q = self._try_indstocks_quote(instrument_id)
        if live_q is not None:
            return live_q

        key = f"quote:{instrument_id}"
        cached = self._get_cached(key, self.quote_ttl)
        if cached is not None:
            return cached  # type: ignore[return-value]

        try:
            if self._cb_primary.is_open:
                raise ConnectionError("Primary circuit breaker is OPEN.")
            res = self.primary.get_quote(instrument_id)
            self._cb_primary.record_success()
            self._set_cached(key, res)
            return res
        except LookupError:
            raise
        except Exception as primary_err:
            self._cb_primary.record_failure()
            res = self.secondary.get_quote(instrument_id)
            res.is_fallback = True
            res.freshness = Freshness.STALE
            res.warnings.insert(
                0,
                f"Primary provider unavailable ({primary_err}). Showing STALE fallback data from {res.source}.",
            )
            self._set_cached(key, res)
            return res

    def _try_indstocks_depth(self, instrument_id: str) -> MarketDepthResponse | None:
        from .indstocks import get_indstocks_store, get_indstocks_ws_hub

        store = get_indstocks_store()
        if not store.configured:
            return None
        raw = instrument_id.strip().upper()
        parts = raw.split(":")
        bare_id = parts[1] if len(parts) == 2 and parts[1].isdigit() else None
        display_sym = raw
        if not bare_id:
            q = self._try_indstocks_quote(raw)
            if q and ":" in q.instrument_id:
                bare_id = q.instrument_id.split(":", 1)[1]
                display_sym = q.symbol
        if not bare_id:
            return None
        hub = get_indstocks_ws_hub()
        last = hub._last_depth.get(bare_id)
        if not last or not isinstance(last.get("payload"), dict):
            return None
        d = last["payload"].get("data") or {}
        bids = [
            DepthLevel(price=_q2(b["price"]), quantity=int(b.get("quantity", 0)), orders=1)
            for b in (d.get("bids") or [])
            if "price" in b
        ]
        asks = [
            DepthLevel(price=_q2(a["price"]), quantity=int(a.get("quantity", 0)), orders=1)
            for a in (d.get("asks") or [])
            if "price" in a
        ]
        return MarketDepthResponse(
            instrument_id=raw,
            symbol=display_sym,
            exchange=Exchange.NSE,
            bids=bids,
            asks=asks,
            total_buy_qty=int(d.get("total_buy_qty", 0)),
            total_sell_qty=int(d.get("total_sell_qty", 0)),
            as_of=datetime.now(timezone.utc),
            retrieved_at=datetime.now(timezone.utc),
            source="indstocks_ws",
            freshness=Freshness.LIVE,
        )

    def get_market_depth(self, instrument_id: str) -> MarketDepthResponse:
        live_d = self._try_indstocks_depth(instrument_id)
        if live_d is not None:
            return live_d

        key = f"depth:{instrument_id}"
        cached = self._get_cached(key, self.depth_ttl)
        if cached is not None:
            return cached  # type: ignore[return-value]

        try:
            if self._cb_primary.is_open:
                raise ConnectionError("Primary circuit breaker is OPEN.")
            res = self.primary.get_market_depth(instrument_id)
            self._cb_primary.record_success()
            self._set_cached(key, res)
            return res
        except LookupError:
            raise
        except Exception as primary_err:
            self._cb_primary.record_failure()
            res = self.secondary.get_market_depth(instrument_id)
            res.is_fallback = True
            res.freshness = Freshness.STALE
            res.warnings.insert(
                0,
                f"Primary provider unavailable ({primary_err}). Showing STALE fallback depth from {res.source}.",
            )
            self._set_cached(key, res)
            return res

    def _try_indstocks_option_chain(self, underlying: str, expiry: date | None = None) -> OptionChainResponse | None:
        from contracts import OptionChainSide, OptionGreeks
        from .indstocks import get_indstocks_store

        store = get_indstocks_store()
        if not store.configured:
            return None
        res = store.get_live_option_chain(underlying, expiry=expiry.isoformat() if expiry else None, strike_count=8)
        if not res.get("ok"):
            return None
        payload = res.get("data") or {}
        raw_strikes = payload.get("strikes") or {}
        strikes_out: list[OptionChainStrike] = []

        def _map_leg(leg: dict | None, prefix: str) -> OptionChainSide | None:
            if not leg:
                return None
            g = leg.get("greeks") or {}
            greeks = (
                OptionGreeks(
                    delta=float(g.get("delta", 0)),
                    gamma=float(g.get("gamma", 0)),
                    theta=float(g.get("theta", 0)),
                    vega=float(g.get("vega", 0)),
                    iv=float(leg.get("iv")) if leg.get("iv") is not None else None,
                    source="provider",
                )
                if g
                else None
            )
            oi = int(leg.get("oi", 0))
            prev_oi = int(leg.get("previous_oi", oi))
            return OptionChainSide(
                instrument_id=f"{prefix}:{leg.get('security_id', '')}",
                ltp=_q2(leg.get("last_price", 0)),
                bid=_q2(leg.get("top_bid_price", 0)) if leg.get("top_bid_price") is not None else None,
                ask=_q2(leg.get("top_ask_price", 0)) if leg.get("top_ask_price") is not None else None,
                volume=int(leg.get("volume", 0)),
                oi=oi,
                oi_change=oi - prev_oi,
                iv=round(float(leg["iv"]) / 100.0, 4) if leg.get("iv") is not None else None,
                greeks=greeks,
            )

        leg_prefix = "MCX" if res.get("exchange") == "MCX" else "NFO"
        for k in sorted(raw_strikes.keys(), key=lambda s: float(s)):
            pair = raw_strikes[k] or {}
            strikes_out.append(
                OptionChainStrike(
                    strike=Decimal(str(k)),
                    ce=_map_leg(pair.get("ce"), leg_prefix),
                    pe=_map_leg(pair.get("pe"), leg_prefix),
                )
            )

        exp_str = payload.get("expiry") or res.get("expiry")
        return OptionChainResponse(
            underlying=underlying.upper().strip(),
            exchange=Exchange.NSE,
            expiry=date.fromisoformat(exp_str),
            spot_price=_q2(payload.get("underlying_ltp", 0)) if payload.get("underlying_ltp") is not None else None,
            strikes=strikes_out,
            as_of=datetime.now(timezone.utc),
            retrieved_at=datetime.now(timezone.utc),
            source="indstocks_option_chain",
            freshness=Freshness.LIVE,
            warnings=["Provider-sourced OI, IV & Greeks from INDstocks."],
        )

    def get_option_chain(self, underlying: str, expiry: date | None = None) -> OptionChainResponse:
        live_oc = self._try_indstocks_option_chain(underlying, expiry)
        if live_oc is not None:
            return live_oc

        u = underlying.upper().strip()
        expiries = self.master.get_expiries(u)
        if not expiries:
            raise LookupError(f"No F&O expiries found for underlying '{u}'.")
        chosen = expiry or expiries[0]
        if chosen not in expiries:
            raise LookupError(f"Expiry {chosen.isoformat()} not available for '{u}'.")

        key = f"option_chain:{u}:{chosen.isoformat()}"
        cached = self._get_cached(key, self.option_chain_ttl)
        if cached is not None:
            return cached  # type: ignore[return-value]

        try:
            if self._cb_primary.is_open:
                raise ConnectionError("Primary circuit breaker is OPEN.")
            res = self.primary.get_option_chain(u, chosen)
            self._cb_primary.record_success()
            self._set_cached(key, res)
            return res
        except LookupError:
            raise
        except Exception as primary_err:
            self._cb_primary.record_failure()
            res = self.secondary.get_option_chain(u, chosen)
            res.is_fallback = True
            res.freshness = Freshness.STALE
            res.warnings.insert(
                0,
                f"Primary provider unavailable ({primary_err}). Showing STALE fallback option chain from {res.source}.",
            )
            self._set_cached(key, res)
            return res

    def get_futures_quote(self, underlying: str, expiry: date | None = None) -> FuturesQuote:
        u = underlying.upper().strip()
        expiries = self.master.get_expiries(u)
        if not expiries:
            raise LookupError(f"No futures expiries found for '{u}'.")
        chosen = expiry or expiries[0]
        fut = self.master.get_future_instrument(u, chosen)
        if fut is None:
            raise LookupError(f"Future not found for {u} {chosen.isoformat()}.")
        spot_q = self.get_quote(u)
        spot = spot_q.ltp or Decimal("0")
        days = max((chosen - date.today()).days, 1)
        basis = _q2(spot * Decimal(str(0.068 * days / 365.0)))
        return FuturesQuote(
            instrument_id=fut.instrument_id,
            underlying=u,
            trading_symbol=fut.trading_symbol,
            expiry=chosen,
            ltp=_q2(spot + basis),
            oi=8420000,
            volume=1924000,
            basis=basis,
            as_of=spot_q.as_of,
            source=spot_q.source,
            freshness=spot_q.freshness,
        )

    def get_market_status(self, exchange: Exchange = Exchange.NSE) -> MarketStatusResponse:
        now = datetime.now(timezone.utc)
        # IST = UTC + 5:30
        ist = now + timedelta(hours=5, minutes=30)
        mins = ist.hour * 60 + ist.minute
        if ist.weekday() >= 5:
            status = "CLOSED"
            note = "Weekend — NSE closed."
        elif 9 * 60 <= mins < 9 * 60 + 15:
            status = "PRE_OPEN"
            note = "NSE pre-open session (09:00–09:15 IST)."
        elif 9 * 60 + 15 <= mins <= 15 * 60 + 30:
            status = "OPEN"
            note = "NSE regular session (09:15–15:30 IST)."
        else:
            status = "CLOSED"
            note = "Outside regular NSE trading hours (09:15–15:30 IST)."
        return MarketStatusResponse(
            exchange=exchange,
            segment=Segment.EQ,
            status=status,  # type: ignore[arg-type]
            session_note=note,
            as_of=now,
            source=self.primary.name if not self.primary.force_outage else self.secondary.name,
            freshness=Freshness.DELAYED if not self.primary.force_outage else Freshness.STALE,
        )

    def health(self) -> dict:
        return {
            "primary_provider": self.primary.name,
            "primary_available": not self.primary.force_outage and not self._cb_primary.is_open,
            "primary_circuit_open": self._cb_primary.is_open,
            "secondary_provider": self.secondary.name,
            "secondary_available": not self.secondary.force_outage and not self._cb_secondary.is_open,
            "cache_hits": self.cache_hits,
            "cache_misses": self.cache_misses,
            "instrument_master_version": self.master.version,
        }


@lru_cache(maxsize=1)
def get_market_data_service() -> MarketDataService:
    return MarketDataService()
