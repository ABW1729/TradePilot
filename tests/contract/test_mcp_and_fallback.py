"""Contract tests for MCP tool registry, permissions, and market-data fallback."""

import pytest

from contracts import Freshness, UserRole
from market_data import MarketDataService
from mcp_server import MCPToolRegistry, ToolPolicyError


def test_mcp_forbids_live_order_tools():
    reg = MCPToolRegistry()
    assert not reg.has_tool("place_live_order")
    assert not reg.has_tool("submit_order")
    with pytest.raises(ToolPolicyError):
        reg.invoke("place_live_order", {})


def test_mcp_analyst_cannot_create_order_draft():
    reg = MCPToolRegistry()
    with pytest.raises(ToolPolicyError):
        reg.invoke(
            "create_order_draft",
            {"instrument_id": "NSE:EQ:RELIANCE", "side": "BUY", "quantity": 10, "price": 1280},
            role=UserRole.ANALYST,
        )


def test_market_data_fallback_marks_stale():
    md = MarketDataService()
    q_primary = md.get_quote("RELIANCE")
    assert q_primary.is_fallback is False
    assert q_primary.freshness == Freshness.DELAYED

    md.set_primary_outage(True)
    q_fallback = md.get_quote("RELIANCE")
    assert q_fallback.is_fallback is True
    assert q_fallback.freshness == Freshness.STALE
    assert any("unavailable" in w.lower() for w in q_fallback.warnings)
