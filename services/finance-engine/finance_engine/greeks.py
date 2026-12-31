"""Black-Scholes option pricing and Greeks calculator (theoretical estimates).

Clearly distinguishes internally calculated theoretical Greeks from provider-sourced values.
"""

from __future__ import annotations

import math

from contracts import OptionGreeks, OptionType


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _norm_pdf(x: float) -> float:
    return (1.0 / math.sqrt(2.0 * math.pi)) * math.exp(-0.5 * x * x)


def black_scholes_price(
    spot: float,
    strike: float,
    time_years: float,
    rate: float,
    volatility: float,
    option_type: OptionType,
) -> float:
    if spot <= 0 or strike <= 0:
        raise ValueError("Spot and strike must be positive.")
    if time_years <= 0 or volatility <= 0:
        if option_type == OptionType.CE:
            return max(spot - strike, 0.0)
        return max(strike - spot, 0.0)

    sqrt_t = math.sqrt(time_years)
    d1 = (math.log(spot / strike) + (rate + 0.5 * volatility * volatility) * time_years) / (
        volatility * sqrt_t
    )
    d2 = d1 - volatility * sqrt_t
    disc = math.exp(-rate * time_years)

    if option_type == OptionType.CE:
        return spot * _norm_cdf(d1) - strike * disc * _norm_cdf(d2)
    return strike * disc * _norm_cdf(-d2) - spot * _norm_cdf(-d1)


def black_scholes_greeks(
    spot: float,
    strike: float,
    time_years: float,
    rate: float,
    volatility: float,
    option_type: OptionType,
) -> OptionGreeks:
    if spot <= 0 or strike <= 0:
        raise ValueError("Spot and strike must be positive.")
    if time_years <= 0 or volatility <= 0:
        if option_type == OptionType.CE:
            delta = 1.0 if spot > strike else (0.5 if spot == strike else 0.0)
        else:
            delta = -1.0 if spot < strike else (-0.5 if spot == strike else 0.0)
        return OptionGreeks(
            delta=round(delta, 4),
            gamma=0.0,
            theta=0.0,
            vega=0.0,
            rho=0.0,
            iv=round(volatility, 4) if volatility > 0 else 0.0,
            source="calculated_black_scholes",
        )

    sqrt_t = math.sqrt(time_years)
    d1 = (math.log(spot / strike) + (rate + 0.5 * volatility * volatility) * time_years) / (
        volatility * sqrt_t
    )
    d2 = d1 - volatility * sqrt_t
    pdf_d1 = _norm_pdf(d1)
    disc = math.exp(-rate * time_years)

    gamma = pdf_d1 / (spot * volatility * sqrt_t)
    vega = (spot * pdf_d1 * sqrt_t) / 100.0  # per 1% change in IV

    if option_type == OptionType.CE:
        delta = _norm_cdf(d1)
        theta = (
            -(spot * pdf_d1 * volatility) / (2.0 * sqrt_t)
            - rate * strike * disc * _norm_cdf(d2)
        ) / 365.0
        rho = (strike * time_years * disc * _norm_cdf(d2)) / 100.0
    else:
        delta = _norm_cdf(d1) - 1.0
        theta = (
            -(spot * pdf_d1 * volatility) / (2.0 * sqrt_t)
            + rate * strike * disc * _norm_cdf(-d2)
        ) / 365.0
        rho = (-strike * time_years * disc * _norm_cdf(-d2)) / 100.0

    return OptionGreeks(
        delta=round(delta, 4),
        gamma=round(gamma, 6),
        theta=round(theta, 4),
        vega=round(vega, 4),
        rho=round(rho, 4),
        iv=round(volatility, 4),
        source="calculated_black_scholes",
    )
