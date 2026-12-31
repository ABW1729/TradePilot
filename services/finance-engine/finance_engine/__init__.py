"""Deterministic finance and strategy calculation engine."""

from .greeks import black_scholes_greeks, black_scholes_price
from .strategies import (
    analyze_strategy,
    build_preset_strategy,
    compare_strategies,
    leg_payoff_at_expiry,
)

__all__ = [
    "analyze_strategy",
    "black_scholes_greeks",
    "black_scholes_price",
    "build_preset_strategy",
    "compare_strategies",
    "leg_payoff_at_expiry",
]
