"""Deterministic multi-leg option strategy payoff, breakeven, and scenario engine.

Uses Python Decimal for all monetary and payoff arithmetic.
"""

from __future__ import annotations

import uuid
from datetime import date
from decimal import ROUND_HALF_UP, Decimal

from contracts import (
    OptionGreeks,
    OptionType,
    OrderSide,
    StrategyComparison,
    StrategyLeg,
    StrategyPayoffPoint,
    StrategyPayoffResult,
    StrategyRequest,
)

from .greeks import black_scholes_greeks

TWO_DP = Decimal("0.01")


def _q2(val: Decimal) -> Decimal:
    return val.quantize(TWO_DP, rounding=ROUND_HALF_UP)


def leg_payoff_at_expiry(leg: StrategyLeg, underlying_price: Decimal) -> Decimal:
    """Compute expiry P&L for a single strategy leg in INR."""
    qty = Decimal(leg.quantity)
    entry = leg.entry_price
    if leg.option_type is None:
        # Equity / future leg
        intrinsic_pnl = underlying_price - entry
        return intrinsic_pnl * qty if leg.side == OrderSide.BUY else -intrinsic_pnl * qty

    if leg.strike is None:
        raise ValueError(f"Option leg {leg.instrument_id} is missing strike price.")

    if leg.option_type == OptionType.CE:
        intrinsic = max(underlying_price - leg.strike, Decimal("0"))
    else:
        intrinsic = max(leg.strike - underlying_price, Decimal("0"))

    if leg.side == OrderSide.BUY:
        return (intrinsic - entry) * qty
    return (entry - intrinsic) * qty


def _total_payoff(legs: list[StrategyLeg], price: Decimal) -> Decimal:
    return sum((leg_payoff_at_expiry(leg, price) for leg in legs), Decimal("0"))


def _compute_net_premium(legs: list[StrategyLeg]) -> tuple[Decimal, str]:
    net = Decimal("0")
    for leg in legs:
        notional = leg.entry_price * Decimal(leg.quantity)
        if leg.side == OrderSide.BUY:
            net -= notional  # cash outflow (debit)
        else:
            net += notional  # cash inflow (credit)
    if net > 0:
        return _q2(net), "CREDIT"
    if net < 0:
        return _q2(net), "DEBIT"
    return Decimal("0.00"), "ZERO"


def _find_breakevens(legs: list[StrategyLeg], low: Decimal, high: Decimal, steps: int = 400) -> list[Decimal]:
    step = (high - low) / Decimal(steps)
    if step <= 0:
        return []
    breakevens: list[Decimal] = []
    prev_p = low
    prev_v = _total_payoff(legs, prev_p)
    for i in range(1, steps + 1):
        curr_p = low + step * Decimal(i)
        curr_v = _total_payoff(legs, curr_p)
        if prev_v == 0:
            be = _q2(prev_p)
            if not breakevens or abs(breakevens[-1] - be) > Decimal("1"):
                breakevens.append(be)
        elif (prev_v < 0 < curr_v) or (prev_v > 0 > curr_v):
            # Linear interpolation between piecewise linear points (exact!)
            ratio = (-prev_v) / (curr_v - prev_v)
            be = _q2(prev_p + (curr_p - prev_p) * ratio)
            if not breakevens or abs(breakevens[-1] - be) > Decimal("1"):
                breakevens.append(be)
        prev_p, prev_v = curr_p, curr_v
    return breakevens


def _slope_at_infinity(legs: list[StrategyLeg]) -> tuple[Decimal, Decimal]:
    """Returns (downside slope as S->0+, upside slope as S->+inf)."""
    up_slope = Decimal("0")
    down_slope = Decimal("0")
    for leg in legs:
        sign = Decimal(leg.quantity) if leg.side == OrderSide.BUY else Decimal(-leg.quantity)
        if leg.option_type is None:
            up_slope += sign
            down_slope -= sign
        elif leg.option_type == OptionType.CE:
            up_slope += sign
        else:
            down_slope += sign  # as S decreases, PE increases by 1 per point
    return down_slope, up_slope


def _aggregate_greeks(
    legs: list[StrategyLeg],
    spot_price: Decimal,
    rate: float,
    days_to_expiry: int,
) -> OptionGreeks:
    t = max(days_to_expiry, 0) / 365.0
    spot = float(spot_price)
    total_delta = total_gamma = total_theta = total_vega = total_rho = 0.0
    for leg in legs:
        sign = float(leg.quantity) if leg.side == OrderSide.BUY else -float(leg.quantity)
        if leg.option_type is None or leg.strike is None:
            total_delta += sign
            continue
        iv = leg.iv if leg.iv is not None else 0.14
        g = black_scholes_greeks(spot, float(leg.strike), t, rate, iv, leg.option_type)
        total_delta += sign * g.delta
        total_gamma += sign * g.gamma
        total_theta += sign * g.theta
        total_vega += sign * g.vega
        total_rho += sign * (g.rho or 0.0)
    return OptionGreeks(
        delta=round(total_delta, 4),
        gamma=round(total_gamma, 6),
        theta=round(total_theta, 4),
        vega=round(total_vega, 4),
        rho=round(total_rho, 4),
        source="calculated_black_scholes",
    )


def _estimate_margin(
    legs: list[StrategyLeg],
    max_loss: Decimal | None,
    spot_price: Decimal,
) -> Decimal:
    has_short = any(l.side == OrderSide.SELL for l in legs)
    if not has_short:
        # Debit spread / long option: max loss is premium paid
        debit = sum(
            (l.entry_price * Decimal(l.quantity) for l in legs if l.side == OrderSide.BUY),
            Decimal("0"),
        )
        return _q2(debit)
    if max_loss is not None and max_loss < 0:
        # Defined-risk short spread: approx max loss + 15% buffer
        return _q2(abs(max_loss) * Decimal("1.15"))
    # Undefined risk: 15% of short notional heuristic
    notional = sum(
        ((l.strike or spot_price) * Decimal(l.quantity) for l in legs if l.side == OrderSide.SELL),
        Decimal("0"),
    )
    return _q2(notional * Decimal("0.15"))


def analyze_strategy(req: StrategyRequest, scenario_prices: list[Decimal] | None = None) -> StrategyPayoffResult:
    spot = req.spot_price
    strikes = [l.strike for l in req.legs if l.strike is not None]
    min_ref = min([spot, *strikes])
    max_ref = max([spot, *strikes])
    pad = max((max_ref - min_ref) * Decimal("0.5"), spot * Decimal(str(req.price_range_pct)))
    low = max(Decimal("1"), _q2(min_ref - pad))
    high = _q2(max_ref + pad)

    curve_points: list[StrategyPayoffPoint] = []
    num_curve = 41
    step = (high - low) / Decimal(num_curve - 1)
    for i in range(num_curve):
        p = _q2(low + step * Decimal(i))
        curve_points.append(StrategyPayoffPoint(underlying_price=p, pnl=_q2(_total_payoff(req.legs, p))))

    # Candidate critical points for exact max profit / max loss
    critical_prices = sorted(set([Decimal("0"), low, high, spot, *strikes]))
    pnls = [_total_payoff(req.legs, p) for p in critical_prices]
    down_slope, up_slope = _slope_at_infinity(req.legs)

    max_profit_unlimited = up_slope > 0
    max_loss_unlimited = up_slope < 0 or (down_slope < 0 and any(l.option_type is None for l in req.legs))

    max_profit = None if max_profit_unlimited else _q2(max(pnls))
    max_loss = None if max_loss_unlimited else _q2(min(pnls))

    breakevens = _find_breakevens(req.legs, low, high)
    net_prem, debit_credit = _compute_net_premium(req.legs)
    greeks = _aggregate_greeks(req.legs, spot, req.risk_free_rate, req.days_to_expiry)
    est_margin = _estimate_margin(req.legs, max_loss, spot)

    if scenario_prices is None:
        scenario_prices = [
            _q2(spot * Decimal("0.95")),
            _q2(spot * Decimal("0.98")),
            _q2(spot),
            _q2(spot * Decimal("1.02")),
            _q2(spot * Decimal("1.05")),
        ]
    scenario_table = [
        StrategyPayoffPoint(underlying_price=_q2(p), pnl=_q2(_total_payoff(req.legs, p)))
        for p in scenario_prices
    ]

    return StrategyPayoffResult(
        strategy_id=f"strat-{uuid.uuid4().hex[:8]}",
        name=req.name,
        underlying=req.underlying.upper(),
        expiry=req.expiry,
        spot_price=_q2(spot),
        legs=req.legs,
        net_premium=net_prem,
        net_debit_credit=debit_credit,  # type: ignore[arg-type]
        max_profit=max_profit,
        max_profit_unlimited=max_profit_unlimited,
        max_loss=max_loss,
        max_loss_unlimited=max_loss_unlimited,
        breakevens=breakevens,
        payoff_curve=curve_points,
        scenario_table=scenario_table,
        greeks=greeks,
        estimated_margin=est_margin,
        assumptions={
            "risk_free_rate": req.risk_free_rate,
            "days_to_expiry": req.days_to_expiry,
            "pricing_model": "Black-Scholes (European approximation; theoretical)",
            "brokerage_and_taxes": "excluded",
            "expiry_payoff": "exact piecewise linear at expiration",
        },
    )


def build_preset_strategy(
    strategy_name: str,
    underlying: str,
    expiry: date,
    spot_price: Decimal,
    lot_size: int = 65,
    strike_step: int = 100,
    iv: float = 0.14,
) -> StrategyRequest:
    """Construct a standard option strategy using deterministic Black-Scholes entry premiums."""
    from .greeks import black_scholes_price

    norm = strategy_name.lower().strip()
    atm = int(round(float(spot_price) / strike_step) * strike_step)
    days = max((expiry - date.today()).days, 1)
    t = days / 365.0
    r = 0.068

    def _opt_leg(strike: int, opt_type: OptionType, side: OrderSide) -> StrategyLeg:
        price = black_scholes_price(float(spot_price), float(strike), t, r, iv, opt_type)
        return StrategyLeg(
            instrument_id=f"NSE:FO:{underlying.upper()}:{expiry.isoformat()}:{strike}:{opt_type.value}",
            symbol=f"{underlying.upper()} {strike} {opt_type.value}",
            side=side,
            quantity=lot_size,
            lot_size=lot_size,
            entry_price=_q2(Decimal(str(price))),
            option_type=opt_type,
            strike=Decimal(str(strike)),
            iv=iv,
        )

    if "bull call" in norm:
        legs = [_opt_leg(atm, OptionType.CE, OrderSide.BUY), _opt_leg(atm + 2 * strike_step, OptionType.CE, OrderSide.SELL)]
        name = f"Bull Call Spread ({atm}/{atm + 2 * strike_step} CE)"
    elif "bull put" in norm:
        legs = [_opt_leg(atm, OptionType.PE, OrderSide.SELL), _opt_leg(atm - 2 * strike_step, OptionType.PE, OrderSide.BUY)]
        name = f"Bull Put Spread ({atm - 2 * strike_step}/{atm} PE)"
    elif "bear put" in norm:
        legs = [_opt_leg(atm, OptionType.PE, OrderSide.BUY), _opt_leg(atm - 2 * strike_step, OptionType.PE, OrderSide.SELL)]
        name = f"Bear Put Spread ({atm}/{atm - 2 * strike_step} PE)"
    elif "bear call" in norm:
        legs = [_opt_leg(atm, OptionType.CE, OrderSide.SELL), _opt_leg(atm + 2 * strike_step, OptionType.CE, OrderSide.BUY)]
        name = f"Bear Call Spread ({atm}/{atm + 2 * strike_step} CE)"
    elif "iron condor" in norm:
        legs = [
            _opt_leg(atm - 3 * strike_step, OptionType.PE, OrderSide.BUY),
            _opt_leg(atm - 1 * strike_step, OptionType.PE, OrderSide.SELL),
            _opt_leg(atm + 1 * strike_step, OptionType.CE, OrderSide.SELL),
            _opt_leg(atm + 3 * strike_step, OptionType.CE, OrderSide.BUY),
        ]
        name = f"Iron Condor ({atm - 3 * strike_step}/{atm - strike_step}/{atm + strike_step}/{atm + 3 * strike_step})"
    elif "straddle" in norm:
        legs = [_opt_leg(atm, OptionType.CE, OrderSide.BUY), _opt_leg(atm, OptionType.PE, OrderSide.BUY)]
        name = f"Long Straddle ({atm})"
    else:
        legs = [_opt_leg(atm, OptionType.CE, OrderSide.BUY), _opt_leg(atm + 2 * strike_step, OptionType.CE, OrderSide.SELL)]
        name = f"Bull Call Spread ({atm}/{atm + 2 * strike_step} CE)"

    return StrategyRequest(
        name=name,
        underlying=underlying.upper(),
        expiry=expiry,
        spot_price=spot_price,
        legs=legs,
        risk_free_rate=r,
        days_to_expiry=days,
    )


def compare_strategies(requests: list[StrategyRequest], scenario_prices: list[Decimal] | None = None) -> StrategyComparison:
    if not requests:
        raise ValueError("At least one strategy request is required for comparison.")
    spot = requests[0].spot_price
    if scenario_prices is None:
        scenario_prices = [
            _q2(spot * Decimal("0.96")),
            _q2(spot),
            _q2(spot * Decimal("1.04")),
        ]
    results = [analyze_strategy(r, scenario_prices=scenario_prices) for r in requests]
    lines = []
    for res in results:
        mp = "Unlimited" if res.max_profit_unlimited else f"₹{res.max_profit}"
        ml = "Unlimited" if res.max_loss_unlimited else f"₹{res.max_loss}"
        be = ", ".join(f"₹{b}" for b in res.breakevens) or "N/A"
        lines.append(f"{res.name}: Max Profit {mp}, Max Loss {ml}, Breakeven {be}, Net {res.net_debit_credit} ₹{abs(res.net_premium)}")
    summary = " | ".join(lines)
    return StrategyComparison(
        strategies=results,
        summary=summary,
        scenario_prices=scenario_prices,
        assumptions={
            "note": "All payoffs and breakevens are deterministic at expiration; entry premiums use Black-Scholes when simulated.",
            "brokerage_and_taxes": "excluded",
        },
    )
