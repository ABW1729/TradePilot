"""Versioned canonical NSE instrument master.

Contains representative NSE equities, indices, futures, and weekly/monthly option
contracts with lot sizes, tick sizes, expiries, and provider token mappings.
"""

from __future__ import annotations

from datetime import date, timedelta
from decimal import Decimal
from functools import lru_cache

from contracts import Exchange, Instrument, InstrumentType, OptionType, Segment


def _next_thursdays(count: int = 3, from_date: date | None = None) -> list[date]:
    today = from_date or date.today()
    days_ahead = (3 - today.weekday()) % 7  # Thursday = 3
    if days_ahead == 0:
        days_ahead = 7
    first = today + timedelta(days=days_ahead)
    return [first + timedelta(weeks=i) for i in range(count)]


class InstrumentMaster:
    def __init__(self, version: str = "2026.12.31-v1", reference_date: date | None = None) -> None:
        self.version = version
        self.effective_date = reference_date or date.today()
        self._instruments: dict[str, Instrument] = {}
        self._by_symbol: dict[str, list[Instrument]] = {}
        self._expiries: dict[str, list[date]] = {}
        self._load_defaults()

    def _register(self, inst: Instrument) -> None:
        self._instruments[inst.instrument_id] = inst
        key = inst.symbol.upper()
        self._by_symbol.setdefault(key, []).append(inst)
        ts_key = inst.trading_symbol.upper()
        if ts_key != key:
            self._by_symbol.setdefault(ts_key, []).append(inst)

    def _load_defaults(self) -> None:
        equities = [
            ("NSE:EQ:RELIANCE", "RELIANCE", "Reliance Industries Ltd", 1, Decimal("0.05"), "2885"),
            ("NSE:EQ:TCS", "TCS", "Tata Consultancy Services Ltd", 1, Decimal("0.05"), "11536"),
            ("NSE:EQ:INFY", "INFY", "Infosys Ltd", 1, Decimal("0.05"), "1594"),
            ("NSE:EQ:HDFCBANK", "HDFCBANK", "HDFC Bank Ltd", 1, Decimal("0.05"), "1333"),
            ("NSE:EQ:ICICIBANK", "ICICIBANK", "ICICI Bank Ltd", 1, Decimal("0.05"), "4963"),
            ("NSE:EQ:SBIN", "SBIN", "State Bank of India", 1, Decimal("0.05"), "3045"),
            ("NSE:EQ:TATAMOTORS", "TATAMOTORS", "Tata Motors Ltd", 1, Decimal("0.05"), "3456"),
        ]
        for iid, sym, name, lot, tick, token in equities:
            self._register(
                Instrument(
                    instrument_id=iid,
                    exchange=Exchange.NSE,
                    segment=Segment.EQ,
                    symbol=sym,
                    trading_symbol=f"{sym}-EQ",
                    name=name,
                    instrument_type=InstrumentType.EQUITY,
                    lot_size=lot,
                    tick_size=tick,
                    provider_token_map={"mock_primary": token, "mock_secondary": f"S{token}"},
                )
            )

        indices = [
            ("NSE:IDX:NIFTY", "NIFTY", "NIFTY 50 Index", 75, Decimal("0.05"), "26000"),
            ("NSE:IDX:BANKNIFTY", "BANKNIFTY", "NIFTY Bank Index", 30, Decimal("0.05"), "26009"),
            ("NSE:IDX:FINNIFTY", "FINNIFTY", "NIFTY Financial Services Index", 65, Decimal("0.05"), "26037"),
        ]
        for iid, sym, name, lot, tick, token in indices:
            self._register(
                Instrument(
                    instrument_id=iid,
                    exchange=Exchange.NSE,
                    segment=Segment.IDX,
                    symbol=sym,
                    trading_symbol=sym,
                    name=name,
                    instrument_type=InstrumentType.INDEX,
                    underlying=sym,
                    lot_size=lot,
                    tick_size=tick,
                    provider_token_map={"mock_primary": token, "mock_secondary": f"S{token}"},
                )
            )

        expiries = _next_thursdays(3, self.effective_date)
        fo_specs = [
            ("NIFTY", 24200, 100, 75, 11),
            ("BANKNIFTY", 51800, 100, 30, 11),
            ("RELIANCE", 1280, 20, 500, 7),
        ]
        for underlying, atm, step, lot_size, count in fo_specs:
            self._expiries[underlying] = list(expiries)
            half = count // 2
            for exp in expiries:
                exp_code = exp.strftime("%d%b%y").upper()
                # Future
                fut_id = f"NSE:FO:{underlying}:{exp.isoformat()}:FUT"
                self._register(
                    Instrument(
                        instrument_id=fut_id,
                        exchange=Exchange.NSE,
                        segment=Segment.FO,
                        symbol=underlying,
                        trading_symbol=f"{underlying}{exp_code}FUT",
                        name=f"{underlying} {exp.isoformat()} Future",
                        instrument_type=InstrumentType.FUTURE,
                        underlying=underlying,
                        expiry=exp,
                        lot_size=lot_size,
                        tick_size=Decimal("0.05"),
                        provider_token_map={
                            "mock_primary": f"FUT-{underlying}-{exp_code}",
                            "mock_secondary": f"SFUT-{underlying}-{exp_code}",
                        },
                    )
                )
                # Options around ATM
                for i in range(-half, half + 1):
                    strike = Decimal(str(atm + i * step))
                    for opt_type in (OptionType.CE, OptionType.PE):
                        opt_id = f"NSE:FO:{underlying}:{exp.isoformat()}:{int(strike)}:{opt_type.value}"
                        self._register(
                            Instrument(
                                instrument_id=opt_id,
                                exchange=Exchange.NSE,
                                segment=Segment.FO,
                                symbol=underlying,
                                trading_symbol=f"{underlying}{exp_code}{int(strike)}{opt_type.value}",
                                name=f"{underlying} {exp.isoformat()} {int(strike)} {opt_type.value}",
                                instrument_type=InstrumentType.OPTION,
                                underlying=underlying,
                                expiry=exp,
                                strike=strike,
                                option_type=opt_type,
                                lot_size=lot_size,
                                tick_size=Decimal("0.05"),
                                provider_token_map={
                                    "mock_primary": f"OPT-{underlying}-{exp_code}-{int(strike)}-{opt_type.value}",
                                    "mock_secondary": f"SOPT-{underlying}-{exp_code}-{int(strike)}-{opt_type.value}",
                                },
                            )
                        )

    def get(self, instrument_id: str) -> Instrument | None:
        return self._instruments.get(instrument_id)

    def get_primary_by_symbol(self, symbol: str) -> Instrument | None:
        sym = symbol.upper().strip()
        if sym in self._instruments:
            return self._instruments[sym]
        candidates = self._by_symbol.get(sym, [])
        for c in candidates:
            if c.instrument_type in (InstrumentType.EQUITY, InstrumentType.INDEX):
                return c
        return candidates[0] if candidates else None

    def search(self, query: str, exchange: str = "NSE", limit: int = 15) -> list[Instrument]:
        q = query.upper().strip()
        if not q:
            return [
                i
                for i in self._instruments.values()
                if i.instrument_type in (InstrumentType.EQUITY, InstrumentType.INDEX)
            ][:limit]
        results: list[Instrument] = []
        for inst in self._instruments.values():
            if inst.exchange.value != exchange.upper():
                continue
            if (
                q in inst.symbol.upper()
                or q in inst.trading_symbol.upper()
                or q in inst.name.upper()
                or q in inst.instrument_id.upper()
            ):
                results.append(inst)
        # Rank exact symbol & equity/index first
        results.sort(
            key=lambda i: (
                0 if i.symbol.upper() == q else 1,
                0 if i.instrument_type in (InstrumentType.EQUITY, InstrumentType.INDEX) else 1,
                i.trading_symbol,
            )
        )
        return results[:limit]

    def get_expiries(self, underlying: str) -> list[date]:
        return list(self._expiries.get(underlying.upper().strip(), []))

    def get_option_instruments(self, underlying: str, expiry: date) -> list[Instrument]:
        u = underlying.upper().strip()
        return sorted(
            [
                i
                for i in self._instruments.values()
                if i.instrument_type == InstrumentType.OPTION
                and i.underlying == u
                and i.expiry == expiry
            ],
            key=lambda i: (i.strike or Decimal(0), i.option_type.value if i.option_type else ""),
        )

    def get_future_instrument(self, underlying: str, expiry: date) -> Instrument | None:
        u = underlying.upper().strip()
        for i in self._instruments.values():
            if (
                i.instrument_type == InstrumentType.FUTURE
                and i.underlying == u
                and i.expiry == expiry
            ):
                return i
        return None


@lru_cache(maxsize=1)
def get_default_instrument_master() -> InstrumentMaster:
    return InstrumentMaster()
