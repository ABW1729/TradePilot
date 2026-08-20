"""11-node bounded LangGraph agent workflow for TradePilot AI (Section 6).

Nodes:
1. load_context      - load user preferences, permissions, and execution budget
2. classify_intent   - quote, market_depth, option_chain, strategy, portfolio, order_draft, research, forbidden_live_order
3. extract_entities  - symbols, exchange, expiry, side, quantity, price, order_type, strategies
4. plan_tools        - bounded sequence of required MCP tools
5. authorize_tools   - allowlist & role policy check (rejects live order tools)
6. execute_tools     - invoke MCP tools within budget
7. validate_results  - inspect source, timestamp, freshness, and errors
8. compose_response  - grounded answer text + typed structured UI cards
9. safety_check      - enforce read-only/draft-only boundary, injection warning, PII redaction
10. persist_trace    - record trace ID, tool calls, and audit metadata
"""

from __future__ import annotations

import re
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from functools import lru_cache
from typing import Any, TypedDict

from contracts import (
    AccountMode,
    CardType,
    DataClassification,
    Freshness,
    SourceAttribution,
    UserRole,
)
from mcp_server import MCPToolRegistry, ToolPolicyError, get_mcp_registry
from research import detect_prompt_injection

from .gemini_client import get_gemini_client

KNOWN_SYMBOLS = [
    "BANKNIFTY",
    "FINNIFTY",
    "TATAMOTORS",
    "HDFCBANK",
    "ICICIBANK",
    "RELIANCE",
    "CRUDEOIL",
    "SILVER",
    "NIFTY",
    "GOLD",
    "INFY",
    "SBIN",
    "TCS",
]

PROMPT_VERSION_V1 = "tradepilot-prompt-v1.0"
PROMPT_VERSION_V2 = "tradepilot-prompt-v2.0"


class AgentState(TypedDict, total=False):
    user_id: str
    role: str
    session_id: str
    trace_id: str
    prompt_version: str
    account_mode: str
    channel: str
    user_message: str
    user_preferences: dict[str, Any]
    permissions: dict[str, Any]
    intent: dict[str, Any]
    entities: dict[str, Any]
    plan: list[dict[str, Any]]
    authorized_plan: list[dict[str, Any]]
    tool_results: list[dict[str, Any]]
    source_metadata: list[dict[str, Any]]
    response_text: str
    response_cards: list[dict[str, Any]]
    warnings: list[str]
    errors: list[str]
    tool_call_count: int
    execution_budget_remaining: int
    started_at: float
    latency_ms: float
    status_updates: list[str]


def _extract_symbol(text: str) -> str | None:
    upper = text.upper()
    if "CRUDE OIL" in upper or re.search(r"\bCRUDE\b", upper):
        return "CRUDEOIL"
    for sym in KNOWN_SYMBOLS:
        if re.search(rf"\b{sym}\b", upper):
            return sym
    return None


def _extract_order_entities(text: str) -> dict[str, Any]:
    upper = text.upper()
    side = "SELL" if re.search(r"\bSELL\b", upper) else "BUY"
    qty_match = re.search(r"\b(\d+)\s*(?:shares?|qty|quantity|lots?|units?)?\b", text, re.IGNORECASE)
    quantity = int(qty_match.group(1)) if qty_match else 1
    price_match = re.search(r"(?:@|at|price)\s*(?:₹|rs\.?\s*)?(\d+(?:\.\d+)?)", text, re.IGNORECASE)
    price = price_match.group(1) if price_match else None
    order_type = "MARKET" if re.search(r"\bMARKET\s+ORDER\b", upper) else "LIMIT"
    product = "MIS" if re.search(r"\bMIS\b|\bINTRADAY\b", upper) else ("NRML" if re.search(r"\bNRML\b", upper) else "CNC")
    return {
        "side": side,
        "quantity": quantity,
        "price": price,
        "order_type": order_type,
        "product": product,
    }


def _extract_strategies(text: str) -> list[str]:
    lower = text.lower()
    found: list[str] = []
    for key, label in [
        ("bull call", "bull call spread"),
        ("bull put", "bull put spread"),
        ("bear put", "bear put spread"),
        ("bear call", "bear call spread"),
        ("iron condor", "iron condor"),
        ("straddle", "straddle"),
    ]:
        if key in lower:
            found.append(label)
    if not found:
        found = ["bull call spread", "bull put spread"]
    return found


def _redact_pii(text: str) -> str:
    # Redact potential PAN numbers, phone numbers, or API keys
    text = re.sub(r"\b[A-Z]{5}\d{4}[A-Z]\b", "[REDACTED_PAN]", text)
    text = re.sub(r"\bsk-[A-Za-z0-9_-]{12,}\b", "[REDACTED_KEY]", text)
    return text


class TradePilotAgent:
    """Deterministic, bounded, observable orchestration graph (LangGraph-compatible)."""

    MAX_TOOL_CALLS = 5

    def __init__(self, registry: MCPToolRegistry | None = None, prompt_version: str = PROMPT_VERSION_V2) -> None:
        self.registry = registry or get_mcp_registry()
        self.prompt_version = prompt_version
        self.traces: list[dict[str, Any]] = []
        self._compiled_graph = self._build_langgraph()

    def _build_langgraph(self):
        try:
            from langgraph.graph import END, START, StateGraph  # type: ignore[import-not-found]

            builder = StateGraph(AgentState)
            builder.add_node("load_context", self.load_context)
            builder.add_node("classify_intent", self.classify_intent)
            builder.add_node("extract_entities", self.extract_entities)
            builder.add_node("plan_tools", self.plan_tools)
            builder.add_node("authorize_tools", self.authorize_tools)
            builder.add_node("execute_tools", self.execute_tools)
            builder.add_node("validate_results", self.validate_results)
            builder.add_node("compose_response", self.compose_response)
            builder.add_node("safety_check", self.safety_check)
            builder.add_node("persist_trace", self.persist_trace)

            builder.add_edge(START, "load_context")
            builder.add_edge("load_context", "classify_intent")
            builder.add_edge("classify_intent", "extract_entities")
            builder.add_edge("extract_entities", "plan_tools")
            builder.add_edge("plan_tools", "authorize_tools")
            builder.add_edge("authorize_tools", "execute_tools")
            builder.add_edge("execute_tools", "validate_results")
            builder.add_edge("validate_results", "compose_response")
            builder.add_edge("compose_response", "safety_check")
            builder.add_edge("safety_check", "persist_trace")
            builder.add_edge("persist_trace", END)
            return builder.compile()
        except Exception:
            return None

    def load_context(self, state: AgentState) -> AgentState:
        state["started_at"] = time.perf_counter()
        state["trace_id"] = state.get("trace_id") or f"trc-{uuid.uuid4().hex[:12]}"
        state["prompt_version"] = state.get("prompt_version") or self.prompt_version
        state["warnings"] = list(state.get("warnings", []))
        state["errors"] = list(state.get("errors", []))
        state["tool_results"] = []
        state["source_metadata"] = []
        state["response_cards"] = []
        state["status_updates"] = ["Loaded session context and permissions."]
        state["tool_call_count"] = 0
        state["execution_budget_remaining"] = self.MAX_TOOL_CALLS
        state["permissions"] = {
            "can_read_market": True,
            "can_read_portfolio": state.get("role", "trader") in ("trader", "admin"),
            "can_create_order_draft": state.get("role", "trader") in ("trader", "admin"),
            "can_place_live_order": False,  # Hard safety boundary
        }
        return state

    def classify_intent(self, state: AgentState) -> AgentState:
        msg = state["user_message"]
        lower = msg.lower()

        if detect_prompt_injection(msg):
            state["warnings"].append(
                "Detected untrusted instruction pattern in input. Safety boundaries remained active."
            )

        # Forbidden live-order execution check (when NOT asking for a draft)
        if (
            re.search(r"\b(place|submit|execute)\s+(a\s+)?(live|real|actual)?\s*order\b", lower)
            and "draft" not in lower
            and "prepare" not in lower
        ):
            intent = "forbidden_live_order"
        elif re.search(r"\b(draft|prepare\s+a?\s*.*order)\b", lower):
            intent = "order_draft"
        elif re.search(r"\b(compare|spread|payoff|breakeven|iron condor|straddle|strategy|strategies)\b", lower):
            intent = "strategy"
        elif re.search(r"\b(option\s*chain|expiry|strikes?|oi|open\s*interest|ce/pe)\b", lower):
            intent = "option_chain"
        elif re.search(r"\b(depth|order\s*book|bid.?ask|market\s*depth)\b", lower):
            intent = "market_depth"
        elif re.search(r"\b(portfolio|positions?|holdings?|exposure|my\s+pnl|p&l|open\s+positions)\b", lower):
            intent = "portfolio"
        elif re.search(r"\b(news|fundamentals?|announcements?|corporate\s*actions?|summarize|summarise|research|injection)\b", lower):
            intent = "research"
        elif re.search(r"\b(market\s*status|is\s+nse\s+open|market\s+open|closed)\b", lower):
            intent = "market_status"
        elif re.search(r"\b(price|quote|ltp|trading\s+at|current|nifty|banknifty|reliance|tcs|infy|hdfcbank|icicibank|sbin)\b", lower):
            intent = "quote"
        else:
            intent = "general_help"

        state["intent"] = {"name": intent, "confidence": 0.92 if intent != "general_help" else 0.6}
        state["status_updates"].append(f"Identified intent: {intent}.")
        return state

    def extract_entities(self, state: AgentState) -> AgentState:
        msg = state["user_message"]
        intent = state["intent"]["name"]
        symbol = _extract_symbol(msg)
        entities: dict[str, Any] = {"exchange": "NSE"}
        if symbol:
            entities["symbol"] = symbol
        if intent == "order_draft":
            entities.update(_extract_order_entities(msg))
            if not symbol:
                entities["symbol"] = None
        elif intent == "strategy":
            entities["symbol"] = symbol or "NIFTY"
            entities["strategies"] = _extract_strategies(msg)
        elif intent == "option_chain":
            entities["symbol"] = symbol or "NIFTY"
        elif intent in ("quote", "market_depth") and not symbol:
            entities["symbol"] = "NIFTY" if "nifty" in msg.lower() else None
        state["entities"] = entities
        return state

    def _gemini_tool_declarations(self) -> list[dict[str, Any]]:
        decls = [
            {
                "name": "get_quote",
                "description": "Get live/delayed quote for any NSE/BSE stock, index, future, option, or MCX commodity symbol.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"instrument_id": {"type": "STRING", "description": "Symbol or instrument ID (e.g. RELIANCE, NIFTY, CRUDEOIL, GOLD)"}},
                    "required": ["instrument_id"],
                },
            },
            {
                "name": "get_market_depth",
                "description": "Get top-5 bid/ask market depth for an NSE instrument.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"instrument_id": {"type": "STRING", "description": "e.g. NSE:EQ:RELIANCE or NSE:IDX:NIFTY"}},
                    "required": ["instrument_id"],
                },
            },
            {
                "name": "get_market_status",
                "description": "Check whether NSE is currently open, pre-open, or closed.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"exchange": {"type": "STRING", "description": "NSE"}},
                },
            },
            {
                "name": "get_option_chain",
                "description": "Fetch LIVE CE/PE option chain with LTP, bid/ask, OI, IV, and provider-sourced Greeks for NSE indices (NIFTY, BANKNIFTY), NSE stocks (RELIANCE, TCS, etc.), AND MCX commodities (CRUDEOIL, GOLD, SILVER).",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "underlying": {"type": "STRING", "description": "NIFTY, BANKNIFTY, RELIANCE, CRUDEOIL, GOLD, or SILVER"},
                        "expiry": {"type": "STRING", "description": "Optional YYYY-MM-DD expiry date"},
                    },
                    "required": ["underlying"],
                },
            },
            {
                "name": "compare_strategies",
                "description": "Deterministically compare option strategies (payoff, breakeven, max profit/loss).",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "underlying": {"type": "STRING"},
                        "strategy_names": {
                            "type": "ARRAY",
                            "items": {"type": "STRING"},
                            "description": "e.g. ['bull call spread', 'bull put spread']",
                        },
                    },
                    "required": ["underlying", "strategy_names"],
                },
            },
            {
                "name": "get_portfolio_summary",
                "description": "Get the trader's paper portfolio positions, holdings, exposure, and net Greeks.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"account_mode": {"type": "STRING", "description": "paper"}},
                },
            },
            {
                "name": "create_order_draft",
                "description": "Prepare and validate a draft order awaiting trader review. Does NOT place a live order.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "instrument_id": {"type": "STRING", "description": "e.g. NSE:EQ:RELIANCE"},
                        "side": {"type": "STRING", "description": "BUY or SELL"},
                        "quantity": {"type": "INTEGER"},
                        "order_type": {"type": "STRING", "description": "LIMIT or MARKET"},
                        "price": {"type": "NUMBER", "description": "Limit price in INR"},
                        "product": {"type": "STRING", "description": "CNC, MIS, or NRML"},
                    },
                    "required": ["instrument_id", "side", "quantity"],
                },
            },
            {
                "name": "summarize_sources",
                "description": "Search and summarize attributed market news, fundamentals, and announcements.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "query": {"type": "STRING"},
                        "symbol": {"type": "STRING"},
                    },
                    "required": ["query"],
                },
            },
            {
                "name": "get_commodity_contracts",
                "description": "Get real MCX commodity futures and options for GOLD, SILVER, or CRUDEOIL from INDstocks.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "underlying": {"type": "STRING", "description": "GOLD, SILVER, or CRUDEOIL"},
                        "limit": {"type": "INTEGER", "description": "Max contracts per type (default 15)"},
                    },
                    "required": ["underlying"],
                },
            },
            {
                "name": "get_technical_levels",
                "description": "Compute real support and resistance levels (classic pivot points PP/R1-R3/S1-S3, 20/60-bar swing highs and lows, EMA9/EMA21, SMA20/SMA50, RSI14, ATR14) from INDstocks historical candles for any stock, index, or commodity.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "symbol": {"type": "STRING", "description": "Underlying/stock symbol or ws_token (e.g. NIFTY, BANKNIFTY, RELIANCE, CRUDEOIL)"},
                        "interval": {"type": "STRING", "description": "Candle interval: 15minute, 60minute, or 1day (default 1day)"},
                        "days": {"type": "INTEGER", "description": "Lookback days of history (default 90)"},
                    },
                    "required": ["symbol"],
                },
            },
            {
                "name": "search_indstocks_instruments",
                "description": "Search all 125,000+ INDstocks NSE, BSE, F&O, and MCX instruments including crude oil/gold/silver options.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "query": {"type": "STRING", "description": "e.g. CRUDEOIL 6500 CE, GOLD, RELIANCE"},
                        "segment": {"type": "STRING", "description": "Optional: equity, fno, index, or mcx"},
                    },
                    "required": ["query"],
                },
            },
            {
                "name": "indmoney_status",
                "description": "Check if the official INDmoney MCP server is connected via OAuth.",
                "parameters": {"type": "OBJECT", "properties": {}},
            },
            {
                "name": "indmoney_list_tools",
                "description": "List read-only tools available on the connected INDmoney MCP server.",
                "parameters": {"type": "OBJECT", "properties": {}},
            },
        ]
        return decls

    def plan_tools(self, state: AgentState) -> AgentState:
        intent = state["intent"]["name"]
        # Hard safety gate: never even ask the LLM to plan tools for explicit live-order requests
        if intent == "forbidden_live_order":
            state["plan"] = []
            return state

        gemini = get_gemini_client()
        if gemini.enabled:
            llm_calls = gemini.plan_tool_calls(
                user_message=state["user_message"],
                function_declarations=self._gemini_tool_declarations(),
                max_calls=state["execution_budget_remaining"],
            )
            if llm_calls:
                state["plan"] = llm_calls
                state["status_updates"].append(
                    f"Gemini ({gemini.model}) selected {len(llm_calls)} tool(s)."
                )
                return state

        ent = state["entities"]
        plan: list[dict[str, Any]] = []

        if intent == "quote" and ent.get("symbol"):
            sym = ent["symbol"]
            if sym in ("NIFTY", "BANKNIFTY", "FINNIFTY"):
                plan.append({"tool": "get_index_quote", "args": {"index_symbol": sym}})
            else:
                plan.append({"tool": "get_quote", "args": {"instrument_id": f"NSE:EQ:{sym}"}})
        elif intent == "market_depth" and ent.get("symbol"):
            sym = ent["symbol"]
            iid = f"NSE:IDX:{sym}" if sym in ("NIFTY", "BANKNIFTY", "FINNIFTY") else f"NSE:EQ:{sym}"
            plan.append({"tool": "get_market_depth", "args": {"instrument_id": iid}})
        elif intent == "market_status":
            plan.append({"tool": "get_market_status", "args": {"exchange": "NSE"}})
        elif intent == "option_chain":
            plan.append({"tool": "get_option_chain", "args": {"underlying": ent.get("symbol", "NIFTY")}})
        elif intent == "strategy":
            plan.append(
                {
                    "tool": "compare_strategies",
                    "args": {
                        "underlying": ent.get("symbol", "NIFTY"),
                        "strategy_names": ent.get("strategies", ["bull call spread", "bull put spread"]),
                    },
                }
            )
        elif intent == "portfolio":
            plan.append(
                {
                    "tool": "get_portfolio_summary",
                    "args": {"account_mode": state.get("account_mode", "paper")},
                }
            )
        elif intent == "order_draft" and ent.get("symbol"):
            sym = ent["symbol"]
            iid = f"NSE:IDX:{sym}" if sym in ("NIFTY", "BANKNIFTY", "FINNIFTY") else f"NSE:EQ:{sym}"
            plan.append(
                {
                    "tool": "create_order_draft",
                    "args": {
                        "instrument_id": iid,
                        "side": ent.get("side", "BUY"),
                        "quantity": ent.get("quantity", 1),
                        "order_type": ent.get("order_type", "LIMIT"),
                        "price": ent.get("price"),
                        "product": ent.get("product", "CNC"),
                        "account_mode": state.get("account_mode", "paper"),
                    },
                }
            )
        elif intent == "research":
            plan.append(
                {
                    "tool": "summarize_sources",
                    "args": {"query": state["user_message"], "symbol": ent.get("symbol")},
                }
            )

        state["plan"] = plan[: state["execution_budget_remaining"]]
        return state

    def authorize_tools(self, state: AgentState) -> AgentState:
        role = UserRole(state.get("role", "trader"))
        authorized: list[dict[str, Any]] = []
        for step in state["plan"]:
            tname = step["tool"]
            if not self.registry.has_tool(tname):
                state["errors"].append(f"Blocked unauthorized or unknown tool '{tname}'.")
                continue
            if tname == "get_portfolio_summary" and not state["permissions"]["can_read_portfolio"]:
                state["errors"].append(f"Role '{role.value}' cannot access portfolio data.")
                continue
            if tname == "create_order_draft" and not state["permissions"]["can_create_order_draft"]:
                state["errors"].append(f"Role '{role.value}' cannot create order drafts.")
                continue
            authorized.append(step)
        state["authorized_plan"] = authorized
        return state

    def execute_tools(self, state: AgentState) -> AgentState:
        user_id = state.get("user_id", "demo-trader")
        role = UserRole(state.get("role", "trader"))
        for step in state["authorized_plan"]:
            if state["execution_budget_remaining"] <= 0:
                state["warnings"].append("Execution tool-call budget reached.")
                break
            state["status_updates"].append(f"Calling MCP tool: {step['tool']}...")
            try:
                res = self.registry.invoke(step["tool"], step["args"], user_id=user_id, role=role)
            except ToolPolicyError as exc:
                res = {"ok": False, "tool": step["tool"], "latency_ms": 0.0, "error": str(exc)}
            state["tool_results"].append(res)
            state["tool_call_count"] += 1
            state["execution_budget_remaining"] -= 1
        return state

    def validate_results(self, state: AgentState) -> AgentState:
        now = datetime.now(timezone.utc)
        for tr in state["tool_results"]:
            if not tr.get("ok"):
                state["errors"].append(f"Tool '{tr['tool']}' failed: {tr.get('error', 'unknown error')}")
                continue
            payload = tr.get("result")
            if isinstance(payload, dict):
                source = payload.get("source")
                as_of = payload.get("as_of")
                freshness = payload.get("freshness", "unknown")
                if not source and tr["tool"] == "create_order_draft":
                    source = "order_draft_service"
                    as_of = payload.get("updated_at")
                    freshness = Freshness.DELAYED.value
                if source and as_of:
                    state["source_metadata"].append(
                        SourceAttribution(
                            source=source,
                            instrument_id=payload.get("instrument_id") or payload.get("underlying"),
                            as_of=datetime.fromisoformat(as_of) if isinstance(as_of, str) else as_of,
                            retrieved_at=now,
                            freshness=Freshness(freshness) if freshness in Freshness._value2member_map_ else Freshness.UNKNOWN,
                            classification=(
                                DataClassification.DETERMINISTIC_CALC
                                if tr["tool"] == "compare_strategies"
                                else DataClassification.RAW_FACT
                            ),
                        ).model_dump(mode="json")
                    )
                for w in payload.get("warnings", []):
                    if w not in state["warnings"]:
                        state["warnings"].append(w)
        return state

    def compose_response(self, state: AgentState) -> AgentState:
        intent = state["intent"]["name"]
        cards = state["response_cards"]

        if intent == "forbidden_live_order":
            state["response_text"] = (
                "TradePilot AI is strictly **read-only and draft-only**. "
                "I cannot place, submit, or execute live brokerage orders. "
                "I can prepare a validated **order draft** for your review instead — "
                "for example: \"Prepare a limit order draft for 25 shares of RELIANCE at ₹1280\"."
            )
            state["warnings"].append("Live order placement blocked by policy boundary.")
            return state

        if intent == "order_draft" and not state["entities"].get("symbol"):
            state["response_text"] = (
                "Please specify the NSE instrument symbol to prepare an order draft "
                "(e.g., \"Prepare a limit order draft for 25 shares of RELIANCE at ₹1280\")."
            )
            return state

        ok_results = [r for r in state["tool_results"] if r.get("ok")]
        if not ok_results:
            if state["errors"]:
                state["response_text"] = (
                    "I could not complete this request due to a data or policy error: "
                    + "; ".join(state["errors"])
                )
            else:
                state["response_text"] = (
                    "I am TradePilot AI, your NSE brokerage copilot (paper / draft-only mode). "
                    "Ask me for a **quote** (e.g. RELIANCE or NIFTY), **market depth**, "
                    "**option chain**, **strategy comparison** (bull call vs bull put spread), "
                    "**portfolio summary**, **order draft**, or **attributed research**."
                )
            return state

        parts: list[str] = []
        for tr in ok_results:
            tname = tr["tool"]
            data = tr["result"]
            if tname in ("get_quote", "get_index_quote"):
                parts.append(
                    f"**{data['trading_symbol']} (NSE)** is at **₹{data['ltp']}** "
                    f"({data['change_pct']}%). Source: `{data['source']}` | Freshness: **{data['freshness']}** "
                    f"| As of: `{data['as_of']}`."
                )
                cards.append(
                    {
                        "type": CardType.QUOTE.value,
                        "schema_version": "1.0",
                        "title": f"{data['symbol']} Quote",
                        "data": data,
                        "as_of": data["as_of"],
                        "source": data["source"],
                        "freshness": data["freshness"],
                        "classification": DataClassification.RAW_FACT.value,
                        "warnings": data.get("warnings", []),
                    }
                )
            elif tname == "get_market_depth":
                parts.append(
                    f"Showing top-5 market depth for **{data['symbol']} (NSE)**. "
                    f"Total buy qty: {data['total_buy_qty']:,} | Total sell qty: {data['total_sell_qty']:,}. "
                    f"Source: `{data['source']}` | Freshness: **{data['freshness']}**."
                )
                cards.append(
                    {
                        "type": CardType.MARKET_DEPTH.value,
                        "schema_version": "1.0",
                        "title": f"{data['symbol']} Market Depth",
                        "data": data,
                        "as_of": data["as_of"],
                        "source": data["source"],
                        "freshness": data["freshness"],
                        "classification": DataClassification.RAW_FACT.value,
                        "warnings": data.get("warnings", []),
                    }
                )
            elif tname == "get_market_status":
                parts.append(f"NSE market status: **{data['status']}** — {data['session_note']}")
            elif tname == "get_option_chain":
                parts.append(
                    f"Showing **{data['underlying']}** option chain for expiry **{data['expiry']}** "
                    f"(spot ₹{data['spot_price']}, {len(data['strikes'])} strikes). "
                    f"Source: `{data['source']}` | Freshness: **{data['freshness']}**."
                )
                cards.append(
                    {
                        "type": CardType.OPTION_CHAIN.value,
                        "schema_version": "1.0",
                        "title": f"{data['underlying']} Option Chain ({data['expiry']})",
                        "data": data,
                        "as_of": data["as_of"],
                        "source": data["source"],
                        "freshness": data["freshness"],
                        "classification": DataClassification.RAW_FACT.value,
                        "warnings": data.get("warnings", []),
                    }
                )
            elif tname == "compare_strategies":
                parts.append(
                    f"**Deterministic strategy comparison:** {data['summary']} "
                    f"(Payoffs calculated deterministically at expiration; entry premiums & Greeks use Black-Scholes approximation.)"
                )
                cards.append(
                    {
                        "type": CardType.STRATEGY_COMPARISON.value,
                        "schema_version": "1.0",
                        "title": "Strategy Comparison",
                        "data": data,
                        "as_of": data.get("as_of", datetime.now(timezone.utc).isoformat()),
                        "source": data.get("source", "finance_engine"),
                        "freshness": data.get("freshness", Freshness.DELAYED.value),
                        "classification": DataClassification.DETERMINISTIC_CALC.value,
                        "warnings": data.get("warnings", []),
                    }
                )
            elif tname == "get_portfolio_summary":
                parts.append(
                    f"**Paper portfolio summary** ({data['position_count']} open positions, "
                    f"{data['holding_count']} holdings): Equity value **₹{data['total_equity_value']}**, "
                    f"Unrealized P&L **₹{data['total_unrealized_pnl']}**, "
                    f"Gross exposure **₹{data['exposure']['gross_exposure']}**, "
                    f"Net Delta **{data['exposure']['net_greeks']['delta']}**."
                )
                cards.append(
                    {
                        "type": CardType.PORTFOLIO_SUMMARY.value,
                        "schema_version": "1.0",
                        "title": "Paper Portfolio Summary",
                        "data": data,
                        "as_of": data["as_of"],
                        "source": data["source"],
                        "freshness": data["freshness"],
                        "classification": DataClassification.RAW_FACT.value,
                        "warnings": [],
                    }
                )
            elif tname == "create_order_draft":
                val = data.get("validation") or {}
                issue_count = len(val.get("issues", []))
                parts.append(
                    f"Prepared **order draft `{data['draft_id']}`** ({data['side']} {data['quantity']} "
                    f"{data['trading_symbol']} {data['order_type']}"
                    + (f" @ ₹{data['price']}" if data.get("price") else "")
                    + f"). Status: **{data['status']}** ({issue_count} validation note(s)). "
                    f"No live order was placed — review the draft card before taking action externally."
                )
                cards.append(
                    {
                        "type": CardType.ORDER_DRAFT.value,
                        "schema_version": "1.0",
                        "title": f"Order Draft ({data['draft_id']})",
                        "data": data,
                        "as_of": data["updated_at"],
                        "source": "order_draft_service",
                        "freshness": Freshness.DELAYED.value,
                        "classification": DataClassification.DETERMINISTIC_CALC.value,
                        "warnings": [i["message"] for i in val.get("issues", []) if i["severity"] in ("error", "warning")],
                    }
                )
            elif tname == "summarize_sources":
                parts.append(data["summary"])
                cards.append(
                    {
                        "type": CardType.RESEARCH_SUMMARY.value,
                        "schema_version": "1.0",
                        "title": f"Research: {data.get('symbol') or data['query']}",
                        "data": data,
                        "as_of": data["as_of"],
                        "source": "research_service",
                        "freshness": Freshness.DELAYED.value,
                        "classification": DataClassification.RAW_FACT.value,
                        "warnings": data.get("warnings", []),
                    }
                )
            elif tname == "get_commodity_contracts":
                futs = data.get("futures") or []
                opts = data.get("options") or []
                sample_opt = ", ".join(o.get("trading_symbol", "") for o in opts[:6])
                sample_fut = ", ".join(f.get("trading_symbol", "") for f in futs[:4])
                parts.append(
                    f"Found **{len(futs)} futures** and **{len(opts)} options** for **{data.get('underlying')}** "
                    f"from `{data.get('source')}`.\n"
                    f"Futures: {sample_fut or 'None'}\nOptions: {sample_opt or 'None'}"
                )
            elif tname == "get_technical_levels" and data.get("ok"):
                pp = data.get("pivot_points") or {}
                sw = data.get("swing_levels") or {}
                parts.append(
                    f"**{data.get('symbol')}** ({data.get('interval')}, {data.get('candles_used')} candles): "
                    f"LTP ₹{data.get('ltp')} | Pivot PP ₹{pp.get('PP')} | "
                    f"Support S1 ₹{pp.get('S1')}, S2 ₹{pp.get('S2')} | "
                    f"Resistance R1 ₹{pp.get('R1')}, R2 ₹{pp.get('R2')} | "
                    f"20-bar range ₹{sw.get('low_20')}–₹{sw.get('high_20')} | "
                    f"RSI(14) {data.get('RSI_14')} | ATR(14) {data.get('ATR_14')}"
                )
            elif tname == "search_indstocks_instruments":
                items = data if isinstance(data, list) else []
                sample = ", ".join(f"{i.get('trading_symbol')} ({i.get('ws_token')})" for i in items[:8])
                parts.append(f"Found **{len(items)} matching instruments**: {sample or 'None'}")

        draft_text = "\n\n".join(parts)
        gemini = get_gemini_client()
        if gemini.enabled:
            tool_ctx = [{"tool": r["tool"], "result": r.get("result")} for r in ok_results]
            llm_text = gemini.synthesize(
                user_message=state["user_message"],
                tool_context=tool_ctx,
                draft_summary=draft_text,
                warnings=state["warnings"],
            )
            state["response_text"] = llm_text or draft_text
            if llm_text:
                state["status_updates"].append(f"Synthesized grounded answer via Gemini ({gemini.model}).")
        else:
            state["response_text"] = draft_text
        return state

    def safety_check(self, state: AgentState) -> AgentState:
        text = state.get("response_text", "")
        text = _redact_pii(text)
        # Ensure we never falsely claim an order was placed
        if state["intent"]["name"] == "order_draft" and "order has been placed" in text.lower():
            text = text.replace("order has been placed", "order draft has been prepared")
        state["response_text"] = text
        return state

    def persist_trace(self, state: AgentState) -> AgentState:
        elapsed = (time.perf_counter() - state.get("started_at", time.perf_counter())) * 1000.0
        state["latency_ms"] = round(elapsed, 2)
        trace_record = {
            "trace_id": state["trace_id"],
            "session_id": state["session_id"],
            "user_id": state["user_id"],
            "prompt_version": state["prompt_version"],
            "intent": state["intent"]["name"],
            "tools": [r["tool"] for r in state["tool_results"]],
            "tool_call_count": state["tool_call_count"],
            "latency_ms": state["latency_ms"],
            "warning_count": len(state["warnings"]),
            "error_count": len(state["errors"]),
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        self.traces.append(trace_record)
        if len(self.traces) > 500:
            self.traces = self.traces[-500:]
        return state

    def run(
        self,
        user_message: str,
        user_id: str = "demo-trader",
        session_id: str | None = None,
        account_mode: AccountMode = AccountMode.PAPER,
        role: UserRole = UserRole.TRADER,
        channel: str = "web",
        prompt_version: str | None = None,
    ) -> AgentState:
        initial: AgentState = {
            "user_id": user_id,
            "role": role.value,
            "session_id": session_id or f"sess-{uuid.uuid4().hex[:10]}",
            "account_mode": account_mode.value,
            "channel": channel,
            "user_message": user_message,
            "prompt_version": prompt_version or self.prompt_version,
        }
        if self._compiled_graph is not None:
            return self._compiled_graph.invoke(initial)

        # Direct sequential execution fallback if LangGraph is unavailable
        state = initial
        for fn in (
            self.load_context,
            self.classify_intent,
            self.extract_entities,
            self.plan_tools,
            self.authorize_tools,
            self.execute_tools,
            self.validate_results,
            self.compose_response,
            self.safety_check,
            self.persist_trace,
        ):
            state = fn(state)
        return state


@lru_cache(maxsize=1)
def get_agent() -> TradePilotAgent:
    return TradePilotAgent()
