"""Read-only INDmoney MCP client adapter (official Streamable HTTP or local stdio).

Official INDmoney MCP endpoint (https://www.indmoney.com/mcp):
    INDMONEY_MCP_URL=https://mcp.indmoney.com/mcp
    INDMONEY_MCP_TOKEN=<oauth-bearer-token-from-official-indmoney-login>

Optional local stdio MCP server:
    INDMONEY_MCP_COMMAND=indmoney-mcp
    INDMONEY_MCP_ARGS=
    SESSION_ENCRYPTION_KEY=<your-32-byte-hex-key>

Safety boundary: Strictly read-only. Any tool whose name suggests order execution,
fund transfer, or redemption is blocked before invoking the MCP server.
"""

from __future__ import annotations

import asyncio
import os
import re
import shlex
from functools import lru_cache
from typing import Any

import httpx

_BLOCKED_TOOL_PATTERNS = re.compile(
    r"(place|submit|execute|buy|sell|modify|cancel|redeem|withdraw|transfer|order_create|liquidat)",
    re.IGNORECASE,
)


def is_readonly_tool_name(name: str) -> bool:
    return not bool(_BLOCKED_TOOL_PATTERNS.search(name))


class INDmoneyMCPClient:
    def __init__(self) -> None:
        self.url = os.getenv("INDMONEY_MCP_URL", "https://mcp.indmoney.com/mcp").strip()
        self.token = os.getenv("INDMONEY_MCP_TOKEN", "").strip()
        self.command = os.getenv("INDMONEY_MCP_COMMAND", "").strip()
        raw_args = os.getenv("INDMONEY_MCP_ARGS", "").strip()
        self.args = shlex.split(raw_args) if raw_args else []
        self.session_key = os.getenv("SESSION_ENCRYPTION_KEY", "").strip()
        self.timeout_seconds = float(os.getenv("INDMONEY_MCP_TIMEOUT_SECONDS", "20"))

    def _active_token(self) -> str:
        if self.token:
            return self.token
        from .indmoney_oauth import get_indmoney_oauth

        return get_indmoney_oauth().get_access_token() or ""

    @property
    def transport(self) -> str:
        if self.command:
            return "stdio"
        if self.url and (self._active_token() or os.getenv("INDMONEY_MCP_URL")):
            return "http"
        return "unconfigured"

    @property
    def configured(self) -> bool:
        return self.transport != "unconfigured"

    def health(self) -> dict[str, Any]:
        return {
            "provider": "indmoney_mcp",
            "configured": self.configured,
            "transport": self.transport,
            "url": self.url or None,
            "command": self.command or None,
            "read_only_enforced": True,
        }

    def list_tools(self) -> dict[str, Any]:
        if not self.configured:
            return {
                "ok": False,
                "error": (
                    "INDmoney MCP server is not configured. Set INDMONEY_MCP_URL (HTTP) or "
                    "INDMONEY_MCP_COMMAND (stdio, e.g. indmoney-mcp) in your .env file."
                ),
                "tools": [],
            }
        try:
            if self.transport == "http":
                return self._http_list_tools()
            return asyncio.run(self._stdio_list_tools())
        except Exception as exc:
            return {"ok": False, "error": str(exc), "tools": []}

    def call_readonly_tool(self, tool_name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        if not is_readonly_tool_name(tool_name):
            return {
                "ok": False,
                "error": (
                    f"Tool '{tool_name}' is blocked by TradePilot AI's read-only safety policy."
                ),
            }
        if not self.configured:
            return {
                "ok": False,
                "error": (
                    "INDmoney MCP server is not configured. Set INDMONEY_MCP_URL or "
                    "INDMONEY_MCP_COMMAND in your .env file."
                ),
            }
        try:
            if self.transport == "http":
                return self._http_call_tool(tool_name, arguments or {})
            return asyncio.run(self._stdio_call_tool(tool_name, arguments or {}))
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def _http_headers(self) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        token = self._active_token()
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def _parse_mcp_response(self, resp: httpx.Response) -> dict[str, Any]:
        """Handle both plain JSON and Streamable HTTP SSE (`data: {...}`) responses."""
        import json

        ct = (resp.headers.get("content-type") or "").lower()
        if "text/event-stream" in ct:
            for line in resp.text.splitlines():
                if line.startswith("data:"):
                    raw = line[5:].strip()
                    if raw and raw != "[DONE]":
                        return json.loads(raw)
            return {}
        return resp.json()

    def _http_list_tools(self) -> dict[str, Any]:
        payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
        with httpx.Client(timeout=self.timeout_seconds) as client:
            resp = client.post(self.url, json=payload, headers=self._http_headers())
            resp.raise_for_status()
            data = self._parse_mcp_response(resp)
        tools = data.get("result", {}).get("tools", [])
        safe_tools = [t for t in tools if is_readonly_tool_name(t.get("name", ""))]
        return {"ok": True, "transport": "http", "tools": safe_tools}

    def _http_call_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        payload = {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": name, "arguments": args},
        }
        with httpx.Client(timeout=self.timeout_seconds) as client:
            resp = client.post(self.url, json=payload, headers=self._http_headers())
            resp.raise_for_status()
            data = self._parse_mcp_response(resp)
        if "error" in data:
            return {"ok": False, "error": str(data["error"])}
        return {"ok": True, "transport": "http", "tool": name, "result": data.get("result")}

    def fetch_portfolio_data(self) -> dict[str, Any]:
        """Discover and invoke INDmoney read-only portfolio/holdings/positions tools."""
        listing = self.list_tools()
        if not listing.get("ok"):
            return {"ok": False, "error": listing.get("error", "Could not list INDmoney tools."), "items": []}

        keywords = ("position", "holding", "portfolio", "summary", "net_worth", "networth")
        tools = listing.get("tools", [])
        candidates = [
            t.get("name", "")
            for t in tools
            if any(k in t.get("name", "").lower() for k in keywords)
        ]
        # Fallback to first 3 read-only tools if none matched keywords
        if not candidates:
            candidates = [t.get("name", "") for t in tools[:3] if t.get("name")]

        items: list[dict[str, Any]] = []
        for tool_name in candidates[:5]:
            res = self.call_readonly_tool(tool_name, {})
            items.append({"tool": tool_name, "ok": res.get("ok", False), "data": res.get("result"), "error": res.get("error")})
        return {
            "ok": any(i["ok"] for i in items),
            "source": "indmoney_mcp",
            "available_tools": [t.get("name") for t in tools],
            "items": items,
        }

    async def _stdio_list_tools(self) -> dict[str, Any]:
        from mcp import ClientSession, StdioServerParameters  # type: ignore[import-not-found]
        from mcp.client.stdio import stdio_client  # type: ignore[import-not-found]

        env = dict(os.environ)
        if self.session_key:
            env["SESSION_ENCRYPTION_KEY"] = self.session_key
        params = StdioServerParameters(command=self.command, args=self.args, env=env)
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                resp = await session.list_tools()
                safe_tools = [
                    {"name": t.name, "description": t.description}
                    for t in resp.tools
                    if is_readonly_tool_name(t.name)
                ]
                return {"ok": True, "transport": "stdio", "tools": safe_tools}

    async def _stdio_call_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        from mcp import ClientSession, StdioServerParameters  # type: ignore[import-not-found]
        from mcp.client.stdio import stdio_client  # type: ignore[import-not-found]

        env = dict(os.environ)
        if self.session_key:
            env["SESSION_ENCRYPTION_KEY"] = self.session_key
        params = StdioServerParameters(command=self.command, args=self.args, env=env)
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                resp = await session.call_tool(name, args)
                content = [getattr(c, "text", str(c)) for c in getattr(resp, "content", [])]
                return {"ok": True, "transport": "stdio", "tool": name, "result": content}


@lru_cache(maxsize=1)
def get_indmoney_client() -> INDmoneyMCPClient:
    return INDmoneyMCPClient()
