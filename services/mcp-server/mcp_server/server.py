"""Optional FastMCP stdio/SSE server wrapper exposing TradePilot AI's typed tools.

Run directly with:
    python -m mcp_server.server
"""

from __future__ import annotations

from .registry import get_mcp_registry


def create_fastmcp_server():
    from mcp.server.fastmcp import FastMCP

    registry = get_mcp_registry()
    mcp = FastMCP("TradePilot AI NSE Brokerage Tools (Read-Only & Draft-Only)")

    @mcp.tool()
    def search_instruments(query: str, exchange: str = "NSE") -> dict:
        """Search canonical NSE instruments by symbol or name."""
        return registry.invoke("search_instruments", {"query": query, "exchange": exchange})

    @mcp.tool()
    def get_quote(instrument_id: str) -> dict:
        """Get NSE quote with source, timestamp, and freshness."""
        return registry.invoke("get_quote", {"instrument_id": instrument_id})

    @mcp.tool()
    def get_market_depth(instrument_id: str) -> dict:
        """Get top-5 bid/ask market depth with source, timestamp, and freshness."""
        return registry.invoke("get_market_depth", {"instrument_id": instrument_id})

    @mcp.tool()
    def get_option_chain(underlying: str, expiry: str | None = None) -> dict:
        """Get CE/PE option chain with OI, IV, and theoretical Black-Scholes Greeks."""
        return registry.invoke("get_option_chain", {"underlying": underlying, "expiry": expiry})

    @mcp.tool()
    def compare_strategies(underlying: str, strategy_names: list[str], expiry: str | None = None) -> dict:
        """Compare option strategies using deterministic payoff and breakeven calculations."""
        return registry.invoke(
            "compare_strategies",
            {"underlying": underlying, "strategy_names": strategy_names, "expiry": expiry},
        )

    @mcp.tool()
    def get_portfolio_summary(user_id: str = "demo-trader", account_mode: str = "paper") -> dict:
        """Get read-only paper portfolio summary, positions, holdings, and exposure."""
        return registry.invoke("get_portfolio_summary", {"account_mode": account_mode}, user_id=user_id)

    @mcp.tool()
    def create_order_draft(
        instrument_id: str,
        side: str,
        quantity: int,
        order_type: str = "LIMIT",
        price: float | None = None,
        product: str = "CNC",
        user_id: str = "demo-trader",
    ) -> dict:
        """Prepare and validate an order draft (does NOT place a live order)."""
        return registry.invoke(
            "create_order_draft",
            {
                "instrument_id": instrument_id,
                "side": side,
                "quantity": quantity,
                "order_type": order_type,
                "price": price,
                "product": product,
            },
            user_id=user_id,
        )

    @mcp.tool()
    def summarize_sources(query: str, symbol: str | None = None) -> dict:
        """Summarize attributed market news and fundamentals with injection defense."""
        return registry.invoke("summarize_sources", {"query": query, "symbol": symbol})

    return mcp


if __name__ == "__main__":
    server = create_fastmcp_server()
    server.run()
