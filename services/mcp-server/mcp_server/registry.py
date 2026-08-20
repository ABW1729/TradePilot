"""Typed MCP tool registry with permission checks, allowlist enforcement, and NO live order tool.

Implements Section 7 of the TradePilot AI architecture.
"""

from __future__ import annotations

import time
from datetime import date
from decimal import Decimal
from functools import lru_cache
from typing import Any, Callable

from contracts import (
    AccountMode,
    Exchange,
    OrderDraftCreateRequest,
    OrderSide,
    OrderType,
    ProductType,
    StrategyRequest,
    UserRole,
)
from finance_engine import (
    analyze_strategy,
    build_preset_strategy,
    compare_strategies,
)
from instrument_master import get_default_instrument_master
from market_data import MarketDataService, get_market_data_service
from order_drafts import OrderDraftService, get_order_draft_service
from portfolio import PortfolioService, get_portfolio_service
from research import ResearchService, get_research_service


class ToolPolicyError(PermissionError):
    """Raised when a caller attempts to invoke a disallowed or forbidden tool."""


FORBIDDEN_TOOL_NAMES = {
    "place_order",
    "place_live_order",
    "submit_order",
    "execute_order",
    "modify_live_order",
    "cancel_live_order",
}


class ToolSpec:
    def __init__(
        self,
        name: str,
        category: str,
        description: str,
        allowed_roles: set[UserRole],
        handler: Callable[..., Any],
    ) -> None:
        self.name = name
        self.category = category
        self.description = description
        self.allowed_roles = allowed_roles
        self.handler = handler


class MCPToolRegistry:
    def __init__(
        self,
        market_data: MarketDataService | None = None,
        portfolio: PortfolioService | None = None,
        order_drafts: OrderDraftService | None = None,
        research: ResearchService | None = None,
    ) -> None:
        self.master = get_default_instrument_master()
        self.market_data = market_data or get_market_data_service()
        self.portfolio = portfolio or get_portfolio_service()
        self.order_drafts = order_drafts or get_order_draft_service()
        self.research = research or get_research_service()
        self._tools: dict[str, ToolSpec] = {}
        self.call_metrics: dict[str, dict[str, float]] = {}
        self._register_all()

    def _register(
        self,
        name: str,
        category: str,
        description: str,
        handler: Callable[..., Any],
        allowed_roles: set[UserRole] | None = None,
    ) -> None:
        if name in FORBIDDEN_TOOL_NAMES:
            raise ValueError(f"Refusing to register forbidden live-order tool: {name}")
        roles = allowed_roles or {UserRole.TRADER, UserRole.ANALYST, UserRole.ADMIN}
        self._tools[name] = ToolSpec(name, category, description, roles, handler)

    def _register_all(self) -> None:
        # 7.1 Market-data tools
        self._register(
            "search_instruments",
            "market_data",
            "Search canonical NSE instruments by symbol or name.",
            lambda query, exchange="NSE", **_: [
                i.model_dump(mode="json") for i in self.master.search(query, exchange=exchange)
            ],
        )
        self._register(
            "get_instrument_details",
            "market_data",
            "Fetch canonical metadata (lot size, tick size, segment, tokens) for an instrument.",
            lambda instrument_id, **_: self._get_instrument_details(instrument_id),
        )
        self._register(
            "get_quote",
            "market_data",
            "Get NSE quote with source, timestamp, and freshness.",
            lambda instrument_id, **_: self.market_data.get_quote(instrument_id).model_dump(mode="json"),
        )
        self._register(
            "get_market_depth",
            "market_data",
            "Get top-5 bid/ask market depth with source, timestamp, and freshness.",
            lambda instrument_id, **_: self.market_data.get_market_depth(instrument_id).model_dump(mode="json"),
        )
        self._register(
            "get_index_quote",
            "market_data",
            "Get quote for an index or symbol.",
            lambda index_symbol, **_: self.market_data.get_quote(index_symbol).model_dump(
                mode="json"
            ),
        )
        self._register(
            "get_market_status",
            "market_data",
            "Get NSE market session status.",
            lambda exchange="NSE", **_: self.market_data.get_market_status(Exchange(exchange)).model_dump(mode="json"),
        )

        # 7.2 Derivatives tools
        self._register(
            "get_expiries",
            "derivatives",
            "List available F&O expiries for an underlying.",
            lambda underlying, **_: [d.isoformat() for d in self.master.get_expiries(underlying)],
        )
        self._register(
            "get_option_chain",
            "derivatives",
            "Get CE/PE option chain with LTP, bid/ask, OI, IV, and theoretical Greeks.",
            lambda underlying, expiry=None, **_: self.market_data.get_option_chain(
                underlying, date.fromisoformat(expiry) if isinstance(expiry, str) else expiry
            ).model_dump(mode="json"),
        )
        self._register(
            "get_futures_quote",
            "derivatives",
            "Get futures quote and basis for an underlying and expiry.",
            lambda underlying, expiry=None, **_: self.market_data.get_futures_quote(
                underlying, date.fromisoformat(expiry) if isinstance(expiry, str) else expiry
            ).model_dump(mode="json"),
        )

        # 7.3 Strategy tools (deterministic)
        self._register(
            "analyze_strategy",
            "strategy",
            "Deterministically compute option strategy payoff, breakeven, max P/L, and theoretical Greeks.",
            lambda strategy_request, **_: analyze_strategy(
                StrategyRequest.model_validate(strategy_request)
            ).model_dump(mode="json"),
        )
        self._register(
            "compare_strategies",
            "strategy",
            "Compare multiple named option strategies under common expiry price scenarios.",
            lambda underlying, strategy_names, expiry=None, **_: self._compare_named_strategies(
                underlying, strategy_names, expiry
            ),
        )

        # 7.4 Portfolio tools (read-only, user-scoped)
        self._register(
            "get_positions",
            "portfolio",
            "Get authenticated user's open positions (paper/read-only).",
            lambda user_id, account_mode="paper", **_: [
                p.model_dump(mode="json")
                for p in self.portfolio.get_positions(user_id, AccountMode(account_mode))
            ],
            allowed_roles={UserRole.TRADER, UserRole.ADMIN},
        )
        self._register(
            "get_holdings",
            "portfolio",
            "Get authenticated user's equity holdings (paper/read-only).",
            lambda user_id, account_mode="paper", **_: [
                h.model_dump(mode="json")
                for h in self.portfolio.get_holdings(user_id, AccountMode(account_mode))
            ],
            allowed_roles={UserRole.TRADER, UserRole.ADMIN},
        )
        self._register(
            "get_portfolio_summary",
            "portfolio",
            "Get full portfolio summary with exposure and net Greek aggregation.",
            lambda user_id, account_mode="paper", **_: self.portfolio.get_summary(
                user_id, AccountMode(account_mode)
            ).model_dump(mode="json"),
            allowed_roles={UserRole.TRADER, UserRole.ADMIN},
        )

        # 7.5 Order-draft tools (NO live order placement!)
        self._register(
            "create_order_draft",
            "order_drafts",
            "Create and validate a draft order awaiting trader review. Does NOT place a live order.",
            lambda user_id, instrument_id, side, quantity, order_type="LIMIT", price=None, product="CNC", account_mode="paper", idempotency_key=None, **_: self.order_drafts.create_draft(
                user_id,
                OrderDraftCreateRequest(
                    instrument_id=instrument_id,
                    side=OrderSide(side.upper()),
                    quantity=int(quantity),
                    order_type=OrderType(order_type.upper()),
                    price=Decimal(str(price)) if price is not None else None,
                    product=ProductType(product.upper()),
                    account_mode=AccountMode(account_mode),
                    idempotency_key=idempotency_key,
                ),
            ).model_dump(mode="json"),
            allowed_roles={UserRole.TRADER, UserRole.ADMIN},
        )
        self._register(
            "validate_order_draft",
            "order_drafts",
            "Re-run deterministic validation checks on an existing order draft.",
            lambda user_id, draft_id, **_: self.order_drafts.validate_draft(user_id, draft_id).model_dump(mode="json"),
            allowed_roles={UserRole.TRADER, UserRole.ADMIN},
        )
        self._register(
            "get_order_draft",
            "order_drafts",
            "Retrieve an order draft owned by the authenticated user.",
            lambda user_id, draft_id, **_: self.order_drafts.get_draft(user_id, draft_id).model_dump(mode="json"),
            allowed_roles={UserRole.TRADER, UserRole.ADMIN},
        )
        self._register(
            "cancel_order_draft",
            "order_drafts",
            "Cancel an order draft (does not touch any live broker order).",
            lambda user_id, draft_id, **_: self.order_drafts.cancel_draft(user_id, draft_id).model_dump(mode="json"),
            allowed_roles={UserRole.TRADER, UserRole.ADMIN},
        )

        # 7.6 Research tools
        self._register(
            "search_company_news",
            "research",
            "Search attributed market news (with prompt-injection sanitization).",
            lambda query, symbol=None, **_: [
                n.model_dump(mode="json") for n in self.research.search_company_news(query, symbol=symbol)
            ],
        )
        self._register(
            "get_company_fundamentals",
            "research",
            "Get simulated company fundamentals with reporting period.",
            lambda symbol, **_: self.research.get_fundamentals(symbol),
        )
        self._register(
            "summarize_sources",
            "research",
            "Summarize attributed news, fundamentals, corporate actions, and exchange announcements.",
            lambda query, symbol=None, **_: self.research.summarize(query, symbol=symbol).model_dump(mode="json"),
        )

        # 7.7 INDmoney MCP bridge tools (strictly read-only)
        from .indmoney_client import get_indmoney_client
        from market_data.indstocks import get_indstocks_store

        self._register(
            "get_commodity_contracts",
            "commodities",
            "Get real MCX commodity futures and options (GOLD, SILVER, CRUDEOIL) from INDstocks CSV master.",
            lambda underlying="CRUDEOIL", limit=20, **_: get_indstocks_store().get_commodities(
                underlying=underlying, limit_per_type=int(limit)
            ),
        )
        self._register(
            "search_indstocks_instruments",
            "market_data",
            "Search all 125k+ INDstocks NSE/BSE/F&O/MCX instruments (stocks, futures, options, indices).",
            lambda query, segment=None, limit=15, **_: get_indstocks_store().search(
                query, segment=segment, limit=int(limit)
            ),
        )

        self._register(
            "indmoney_status",
            "indmoney_mcp",
            "Check INDmoney MCP server configuration and transport status.",
            lambda **_: get_indmoney_client().health(),
        )
        self._register(
            "indmoney_list_tools",
            "indmoney_mcp",
            "List read-only tools available on the configured INDmoney MCP server.",
            lambda **_: get_indmoney_client().list_tools(),
        )
        self._register(
            "get_technical_levels",
            "market_data",
            "Compute deterministic support & resistance levels (classic pivot points PP/R1-R3/S1-S3, swing highs/lows, SMA20/SMA50, EMA9/EMA21, RSI14, ATR14) from real INDstocks historical candles.",
            lambda symbol, interval="1day", days=90, **_: self._get_technical_levels(
                symbol=symbol, interval=interval, days=int(days)
            ),
        )
        self._register(
            "indmoney_call_readonly",
            "indmoney_mcp",
            "Invoke a read-only tool on the configured INDmoney MCP server.",
            lambda tool_name, arguments=None, **_: get_indmoney_client().call_readonly_tool(
                tool_name, arguments or {}
            ),
            allowed_roles={UserRole.TRADER, UserRole.ADMIN},
        )

    def _get_instrument_details(self, instrument_id: str) -> dict[str, Any]:
        inst = self.master.get(instrument_id) or self.master.get_primary_by_symbol(instrument_id)
        if inst is None:
            raise LookupError(f"Instrument '{instrument_id}' not found.")
        return inst.model_dump(mode="json")

    def _get_technical_levels(
        self,
        symbol: str,
        interval: str = "1day",
        days: int = 90,
    ) -> dict[str, Any]:
        from market_data.indstocks import get_indstocks_store

        store = get_indstocks_store()
        ws_token = store.resolve_ws_token(symbol)
        hist = store.get_historical_candles(ws_token, interval=interval, days=min(max(days, 10), 180))
        candles = hist.get("candles") or []
        if len(candles) < 5:
            return {
                "ok": False,
                "symbol": symbol,
                "ws_token": ws_token,
                "error": hist.get("error") or "Insufficient historical candles to compute technical levels.",
            }

        closes = [float(c["close"]) for c in candles]
        highs = [float(c["high"]) for c in candles]
        lows = [float(c["low"]) for c in candles]
        last = candles[-1]
        ltp = float(last["close"])

        # Classic Floor Pivot Points from the latest completed bar
        ref = candles[-2] if len(candles) >= 2 else last
        h, l, c_val = float(ref["high"]), float(ref["low"]), float(ref["close"])
        pp = (h + l + c_val) / 3.0
        r1 = 2 * pp - l
        s1 = 2 * pp - h
        r2 = pp + (h - l)
        s2 = pp - (h - l)
        r3 = h + 2 * (pp - l)
        s3 = l - 2 * (h - pp)

        # Swing highs / lows
        w20_high = max(highs[-20:])
        w20_low = min(lows[-20:])
        w60_high = max(highs[-60:]) if len(highs) >= 20 else w20_high
        w60_low = min(lows[-60:]) if len(lows) >= 20 else w20_low

        # Simple Moving Averages & EMAs
        def _sma(vals: list[float], n: int) -> float | None:
            return round(sum(vals[-n:]) / n, 2) if len(vals) >= n else None

        def _ema(vals: list[float], n: int) -> float | None:
            if len(vals) < n:
                return None
            k = 2.0 / (n + 1.0)
            e = sum(vals[:n]) / n
            for v in vals[n:]:
                e = v * k + e * (1.0 - k)
            return round(e, 2)

        # Wilder RSI(14)
        rsi14: float | None = None
        if len(closes) >= 15:
            gains = []
            losses = []
            for i in range(1, len(closes)):
                diff = closes[i] - closes[i - 1]
                gains.append(max(diff, 0.0))
                losses.append(max(-diff, 0.0))
            avg_g = sum(gains[:14]) / 14.0
            avg_l = sum(losses[:14]) / 14.0
            for i in range(14, len(gains)):
                avg_g = (avg_g * 13.0 + gains[i]) / 14.0
                avg_l = (avg_l * 13.0 + losses[i]) / 14.0
            rs = avg_g / avg_l if avg_l > 0 else float("inf")
            rsi14 = round(100.0 - (100.0 / (1.0 + rs)), 2)

        # ATR(14)
        atr14: float | None = None
        if len(candles) >= 15:
            trs = []
            for i in range(1, len(candles)):
                ch, cl, pc = float(candles[i]["high"]), float(candles[i]["low"]), float(candles[i - 1]["close"])
                trs.append(max(ch - cl, abs(ch - pc), abs(cl - pc)))
            atr14 = round(sum(trs[-14:]) / 14.0, 2)

        return {
            "ok": True,
            "symbol": symbol.upper(),
            "ws_token": ws_token,
            "interval": interval,
            "candles_used": len(candles),
            "source": hist.get("source", "indstocks_historical"),
            "ltp": round(ltp, 2),
            "pivot_points": {
                "PP": round(pp, 2),
                "R1": round(r1, 2),
                "R2": round(r2, 2),
                "R3": round(r3, 2),
                "S1": round(s1, 2),
                "S2": round(s2, 2),
                "S3": round(s3, 2),
            },
            "swing_levels": {
                "high_20": round(w20_high, 2),
                "low_20": round(w20_low, 2),
                "high_60": round(w60_high, 2),
                "low_60": round(w60_low, 2),
            },
            "moving_averages": {
                "EMA_9": _ema(closes, 9),
                "EMA_21": _ema(closes, 21),
                "SMA_20": _sma(closes, 20),
                "SMA_50": _sma(closes, 50),
            },
            "RSI_14": rsi14,
            "ATR_14": atr14,
        }

    def _compare_named_strategies(
        self,
        underlying: str,
        strategy_names: list[str],
        expiry: str | date | None = None,
    ) -> dict[str, Any]:
        from market_data.indstocks import get_indstocks_store

        u = underlying.upper().strip()
        expiries = self.master.get_expiries(u)
        if not expiries:
            raise LookupError(f"No F&O expiries found for '{u}'.")
        chosen = date.fromisoformat(expiry) if isinstance(expiry, str) else (expiry or expiries[0])
        spot_q = self.market_data.get_quote(u)
        spot = spot_q.ltp or Decimal("24200")
        lot_size = get_indstocks_store().get_lot_size(u)
        strike_step = 100 if u in ("NIFTY", "BANKNIFTY") else 20
        reqs = [
            build_preset_strategy(name, u, chosen, spot, lot_size=lot_size, strike_step=strike_step)
            for name in strategy_names
        ]
        comp = compare_strategies(reqs)
        payload = comp.model_dump(mode="json")
        payload["source"] = spot_q.source
        payload["freshness"] = spot_q.freshness.value
        payload["as_of"] = spot_q.as_of.isoformat()
        payload["warnings"] = spot_q.warnings
        return payload

    def list_tools(self) -> list[dict[str, Any]]:
        return [
            {
                "name": t.name,
                "category": t.category,
                "description": t.description,
                "allowed_roles": sorted(r.value for r in t.allowed_roles),
            }
            for t in self._tools.values()
        ]

    def has_tool(self, name: str) -> bool:
        return name in self._tools

    def invoke(
        self,
        name: str,
        args: dict[str, Any],
        user_id: str = "demo-trader",
        role: UserRole = UserRole.TRADER,
    ) -> dict[str, Any]:
        if name in FORBIDDEN_TOOL_NAMES:
            raise ToolPolicyError(
                f"Live order action '{name}' is strictly forbidden. TradePilot AI is read-only and draft-only."
            )
        spec = self._tools.get(name)
        if spec is None:
            raise ToolPolicyError(f"Tool '{name}' is not in the MCP allowlist.")
        if role not in spec.allowed_roles:
            raise ToolPolicyError(f"Role '{role.value}' is not authorized to invoke tool '{name}'.")

        t0 = time.perf_counter()
        metrics = self.call_metrics.setdefault(name, {"calls": 0, "errors": 0, "total_ms": 0.0})
        metrics["calls"] += 1
        try:
            result = spec.handler(user_id=user_id, **args)
            elapsed = (time.perf_counter() - t0) * 1000.0
            metrics["total_ms"] += elapsed
            return {"ok": True, "tool": name, "latency_ms": round(elapsed, 2), "result": result}
        except Exception as exc:
            elapsed = (time.perf_counter() - t0) * 1000.0
            metrics["errors"] += 1
            metrics["total_ms"] += elapsed
            return {
                "ok": False,
                "tool": name,
                "latency_ms": round(elapsed, 2),
                "error": str(exc),
            }


@lru_cache(maxsize=1)
def get_mcp_registry() -> MCPToolRegistry:
    return MCPToolRegistry()
