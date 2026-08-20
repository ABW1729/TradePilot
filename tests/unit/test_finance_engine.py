"""Unit tests for deterministic finance engine (payoffs, breakevens, Black-Scholes Greeks)."""

from datetime import date, timedelta
from decimal import Decimal

from contracts import OptionType, OrderSide, StrategyLeg, StrategyRequest
from finance_engine import analyze_strategy, black_scholes_greeks, black_scholes_price, build_preset_strategy, compare_strategies


def test_bull_call_spread_payoff_and_breakeven():
    exp = date.today() + timedelta(days=7)
    req = StrategyRequest(
        name="Bull Call Spread",
        underlying="NIFTY",
        expiry=exp,
        spot_price=Decimal("24200"),
        legs=[
            StrategyLeg(
                instrument_id="L1",
                side=OrderSide.BUY,
                quantity=75,
                lot_size=75,
                entry_price=Decimal("180"),
                option_type=OptionType.CE,
                strike=Decimal("24200"),
            ),
            StrategyLeg(
                instrument_id="L2",
                side=OrderSide.SELL,
                quantity=75,
                lot_size=75,
                entry_price=Decimal("80"),
                option_type=OptionType.CE,
                strike=Decimal("24400"),
            ),
        ],
    )
    res = analyze_strategy(req)
    assert res.net_debit_credit == "DEBIT"
    assert res.net_premium == Decimal("-7500.00")
    assert res.max_loss == Decimal("-7500.00")
    assert res.max_profit == Decimal("7500.00")
    assert not res.max_profit_unlimited
    assert not res.max_loss_unlimited
    assert any(abs(b - Decimal("24300")) < Decimal("2") for b in res.breakevens)


def test_black_scholes_call_put_bounds():
    call_p = black_scholes_price(24200, 24200, 7 / 365, 0.068, 0.14, OptionType.CE)
    put_p = black_scholes_price(24200, 24200, 7 / 365, 0.068, 0.14, OptionType.PE)
    assert call_p > 0 and put_p > 0
    cg = black_scholes_greeks(24200, 24200, 7 / 365, 0.068, 0.14, OptionType.CE)
    pg = black_scholes_greeks(24200, 24200, 7 / 365, 0.068, 0.14, OptionType.PE)
    assert 0.4 < cg.delta < 0.7
    assert -0.6 < pg.delta < -0.3
    assert cg.gamma > 0 and cg.vega > 0


def test_compare_strategies_preset():
    exp = date.today() + timedelta(days=7)
    s1 = build_preset_strategy("bull call spread", "NIFTY", exp, Decimal("24200"))
    s2 = build_preset_strategy("bull put spread", "NIFTY", exp, Decimal("24200"))
    comp = compare_strategies([s1, s2])
    assert len(comp.strategies) == 2
    assert len(comp.scenario_prices) == 3
    assert "Bull Call Spread" in comp.summary
    assert "Bull Put Spread" in comp.summary
