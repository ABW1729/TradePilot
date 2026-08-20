"""Unit tests for Gemini client fallback and INDmoney MCP read-only safety."""

from agent.gemini_client import GeminiClient
from mcp_server import INDmoneyMCPClient, INDmoneyOAuthManager, generate_pkce_pair, is_readonly_tool_name


def test_indmoney_pkce_and_oauth_state():
    verifier, challenge = generate_pkce_pair()
    assert len(verifier) >= 43
    assert verifier != challenge
    assert "=" not in challenge

    mgr = INDmoneyOAuthManager()
    mgr.disconnect()
    assert mgr.status()["connected"] is False
    bad = mgr.handle_callback(state="invalid-state", code="dummy-code")
    assert bad["ok"] is False


def test_gemini_client_disabled_without_key(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    client = GeminiClient()
    assert client.enabled is False
    assert client.synthesize("NIFTY quote", [], "NIFTY at 24218.50") is None
    assert client.health()["configured"] is False


def test_indmoney_blocks_mutating_tools():
    assert is_readonly_tool_name("get_holdings") is True
    assert is_readonly_tool_name("portfolio_summary") is True
    assert is_readonly_tool_name("get_option_chain") is True
    assert is_readonly_tool_name("place_order") is False
    assert is_readonly_tool_name("buy_stock") is False
    assert is_readonly_tool_name("redeem_mf") is False
    assert is_readonly_tool_name("transfer_funds") is False

    client = INDmoneyMCPClient()
    res = client.call_readonly_tool("place_order", {"symbol": "RELIANCE"})
    assert res["ok"] is False
    assert "read-only" in res["error"].lower()
