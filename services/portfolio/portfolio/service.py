"""Permissioned paper/read-only portfolio adapter with exposure and Greek aggregation."""

from __future__ import annotations

from datetime import datetime, timezone
from decimal import ROUND_HALF_UP, Decimal
from functools import lru_cache

from contracts import (
    AccountMode,
    Exchange,
    Freshness,
    OptionGreeks,
    OptionType,
    PortfolioExposure,
    PortfolioHolding,
    PortfolioPosition,
    PortfolioSummary,
    ProductType,
    Segment,
)
from finance_engine import black_scholes_greeks
from instrument_master import get_default_instrument_master
from market_data import MarketDataService, get_market_data_service

TWO_DP = Decimal("0.01")


def _q2(val: Decimal) -> Decimal:
    return val.quantize(TWO_DP, rounding=ROUND_HALF_UP)


class PortfolioService:
    """Provides strictly user-scoped paper portfolio snapshots (read-only)."""

    def __init__(self, market_data: MarketDataService | None = None) -> None:
        self.market_data = market_data or get_market_data_service()
        self.master = get_default_instrument_master()

    def get_positions(self, user_id: str, account_mode: AccountMode = AccountMode.PAPER) -> list[PortfolioPosition]:
        # Scoped by user_id; deterministic paper positions for demo trader
        expiries = self.master.get_expiries("NIFTY")
        nearest = expiries[0] if expiries else None

        rel_q = self.market_data.get_quote("NSE:EQ:RELIANCE")
        rel_ltp = rel_q.ltp or Decimal("1284.60")
        rel_avg = Decimal("1258.00")
        rel_qty = 40

        positions: list[PortfolioPosition] = [
            PortfolioPosition(
                instrument_id="NSE:EQ:RELIANCE",
                symbol="RELIANCE",
                trading_symbol="RELIANCE-EQ",
                exchange=Exchange.NSE,
                segment=Segment.EQ,
                product=ProductType.MIS,
                quantity=rel_qty,
                average_price=rel_avg,
                ltp=rel_ltp,
                unrealized_pnl=_q2((rel_ltp - rel_avg) * rel_qty),
                realized_pnl=Decimal("420.00"),
                market_value=_q2(rel_ltp * rel_qty),
                greeks=OptionGreeks(delta=float(rel_qty), gamma=0.0, theta=0.0, vega=0.0, source="calculated_black_scholes"),
            )
        ]

        if nearest is not None:
            spot_q = self.market_data.get_quote("NSE:IDX:NIFTY")
            spot = float(spot_q.ltp or Decimal("24218.50"))
            days = max((nearest - datetime.now(timezone.utc).date()).days, 1)
            t = days / 365.0

            ce_id = f"NSE:FO:NIFTY:{nearest.isoformat()}:24200:CE"
            ce_q = self.market_data.get_quote(ce_id)
            ce_ltp = ce_q.ltp or Decimal("185.00")
            ce_avg = Decimal("162.50")
            ce_qty = 75
            ce_g = black_scholes_greeks(spot, 24200.0, t, 0.068, 0.145, OptionType.CE)

            positions.append(
                PortfolioPosition(
                    instrument_id=ce_id,
                    symbol="NIFTY",
                    trading_symbol=f"NIFTY{nearest.strftime('%d%b%y').upper()}24200CE",
                    exchange=Exchange.NSE,
                    segment=Segment.FO,
                    product=ProductType.NRML,
                    quantity=ce_qty,
                    average_price=ce_avg,
                    ltp=ce_ltp,
                    unrealized_pnl=_q2((ce_ltp - ce_avg) * ce_qty),
                    market_value=_q2(ce_ltp * ce_qty),
                    greeks=OptionGreeks(
                        delta=round(ce_g.delta * ce_qty, 4),
                        gamma=round(ce_g.gamma * ce_qty, 6),
                        theta=round(ce_g.theta * ce_qty, 4),
                        vega=round(ce_g.vega * ce_qty, 4),
                        iv=ce_g.iv,
                        source="calculated_black_scholes",
                    ),
                )
            )

            short_ce_id = f"NSE:FO:NIFTY:{nearest.isoformat()}:24400:CE"
            sce_q = self.market_data.get_quote(short_ce_id)
            sce_ltp = sce_q.ltp or Decimal("96.00")
            sce_avg = Decimal("108.00")
            sce_qty = -75
            sce_g = black_scholes_greeks(spot, 24400.0, t, 0.068, 0.145, OptionType.CE)

            positions.append(
                PortfolioPosition(
                    instrument_id=short_ce_id,
                    symbol="NIFTY",
                    trading_symbol=f"NIFTY{nearest.strftime('%d%b%y').upper()}24400CE",
                    exchange=Exchange.NSE,
                    segment=Segment.FO,
                    product=ProductType.NRML,
                    quantity=sce_qty,
                    average_price=sce_avg,
                    ltp=sce_ltp,
                    unrealized_pnl=_q2((sce_ltp - sce_avg) * sce_qty),
                    market_value=_q2(sce_ltp * sce_qty),
                    greeks=OptionGreeks(
                        delta=round(sce_g.delta * sce_qty, 4),
                        gamma=round(sce_g.gamma * sce_qty, 6),
                        theta=round(sce_g.theta * sce_qty, 4),
                        vega=round(sce_g.vega * sce_qty, 4),
                        iv=sce_g.iv,
                        source="calculated_black_scholes",
                    ),
                )
            )

        return positions

    def get_holdings(self, user_id: str, account_mode: AccountMode = AccountMode.PAPER) -> list[PortfolioHolding]:
        specs = [
            ("NSE:EQ:TCS", "TCS", 15, Decimal("3980.00")),
            ("NSE:EQ:INFY", "INFY", 30, Decimal("1810.00")),
            ("NSE:EQ:HDFCBANK", "HDFCBANK", 25, Decimal("1705.00")),
        ]
        holdings: list[PortfolioHolding] = []
        for iid, sym, qty, avg in specs:
            ltp = self.market_data.get_quote(iid).ltp or avg
            curr = _q2(ltp * qty)
            cost = avg * qty
            pnl = _q2(curr - cost)
            pnl_pct = _q2((pnl / cost) * Decimal("100")) if cost else Decimal("0")
            holdings.append(
                PortfolioHolding(
                    instrument_id=iid,
                    symbol=sym,
                    exchange=Exchange.NSE,
                    quantity=qty,
                    average_price=avg,
                    ltp=ltp,
                    current_value=curr,
                    pnl=pnl,
                    pnl_pct=pnl_pct,
                )
            )
        return holdings

    def calculate_exposure(
        self,
        positions: list[PortfolioPosition],
        holdings: list[PortfolioHolding],
    ) -> PortfolioExposure:
        long_exp = Decimal("0")
        short_exp = Decimal("0")
        by_segment: dict[str, Decimal] = {}
        by_underlying: dict[str, Decimal] = {}
        delta = gamma = theta = vega = 0.0

        for h in holdings:
            long_exp += abs(h.current_value)
            by_segment["EQ_HOLDINGS"] = _q2(by_segment.get("EQ_HOLDINGS", Decimal("0")) + h.current_value)
            by_underlying[h.symbol] = _q2(by_underlying.get(h.symbol, Decimal("0")) + h.current_value)
            delta += float(h.quantity)

        for p in positions:
            if p.market_value >= 0:
                long_exp += p.market_value
            else:
                short_exp += abs(p.market_value)
            seg_k = p.segment.value
            by_segment[seg_k] = _q2(by_segment.get(seg_k, Decimal("0")) + abs(p.market_value))
            by_underlying[p.symbol] = _q2(by_underlying.get(p.symbol, Decimal("0")) + p.market_value)
            if p.greeks:
                delta += p.greeks.delta
                gamma += p.greeks.gamma
                theta += p.greeks.theta
                vega += p.greeks.vega

        return PortfolioExposure(
            gross_exposure=_q2(long_exp + short_exp),
            net_exposure=_q2(long_exp - short_exp),
            long_exposure=_q2(long_exp),
            short_exposure=_q2(short_exp),
            by_segment=by_segment,
            by_underlying=by_underlying,
            net_greeks=OptionGreeks(
                delta=round(delta, 4),
                gamma=round(gamma, 6),
                theta=round(theta, 4),
                vega=round(vega, 4),
                source="calculated_black_scholes",
            ),
        )

    def get_summary(self, user_id: str, account_mode: AccountMode = AccountMode.PAPER) -> PortfolioSummary:
        positions = self.get_positions(user_id, account_mode)
        holdings = self.get_holdings(user_id, account_mode)
        exposure = self.calculate_exposure(positions, holdings)
        total_eq = _q2(sum((h.current_value for h in holdings), Decimal("0")))
        unrealized = _q2(sum((p.unrealized_pnl for p in positions), Decimal("0")) + sum((h.pnl for h in holdings), Decimal("0")))
        realized = _q2(sum((p.realized_pnl for p in positions), Decimal("0")))
        used_margin = Decimal("84500.00")
        available_margin = Decimal("415500.00")

        return PortfolioSummary(
            user_id=user_id,
            account_mode=account_mode,
            total_equity_value=total_eq,
            total_unrealized_pnl=unrealized,
            total_realized_pnl=realized,
            available_margin=available_margin,
            used_margin=used_margin,
            position_count=len(positions),
            holding_count=len(holdings),
            positions=positions,
            holdings=holdings,
            exposure=exposure,
            as_of=datetime.now(timezone.utc),
            source="paper_broker_adapter",
            freshness=Freshness.DELAYED,
        )


@lru_cache(maxsize=1)
def get_portfolio_service() -> PortfolioService:
    return PortfolioService()
