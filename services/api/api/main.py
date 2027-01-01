"""FastAPI backend gateway for TradePilot AI (Section 5).

Safety boundary: NO live order submission endpoint exists in this API.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid
from contextlib import asynccontextmanager
from datetime import date, datetime, timezone
from collections.abc import Mapping
from pathlib import Path
from typing import Any

# Ensure monorepo packages/services are importable when running uvicorn directly
_ROOT = Path(__file__).resolve().parents[3]
try:
    from dotenv import load_dotenv  # type: ignore[import-not-found]

    load_dotenv(_ROOT / ".env", override=False)
except ImportError:
    pass
for _p in [
    "packages/contracts",
    "packages/instrument-master",
    "services/market-data",
    "services/finance-engine",
    "services/portfolio",
    "services/order-drafts",
    "services/research",
    "services/voice",
    "services/mcp-server",
    "services/agent",
    "services/api",
    "evals",
]:
    _full = str(_ROOT / _p)
    if _full not in sys.path:
        sys.path.insert(0, _full)

from agent import get_agent
from agent.gemini_client import get_gemini_client
from contracts import (
    AccountMode,
    AgentChatRequest,
    AgentChatResponse,
    OrderDraftCreateRequest,
    SourceAttribution,
    StreamEvent,
    StreamEventType,
    StrategyRequest,
    TraderPreferences,
    TraderPreferencesUpdate,
    UserRole,
    VoiceQueryRequest,
    VoiceQueryResponse,
)
from fastapi import Depends, FastAPI, Header, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse, RedirectResponse, StreamingResponse
from finance_engine import analyze_strategy, build_preset_strategy, compare_strategies
from instrument_master import get_default_instrument_master
from market_data import get_market_data_service
from market_data.indstocks import (
    get_indstocks_store,
    get_indstocks_ws_hub,
    relay_indstocks_ws,
    stream_simulated_ticks,
)
from mcp_server import get_indmoney_client, get_indmoney_oauth, get_mcp_registry
from order_drafts import get_order_draft_service
from portfolio import get_portfolio_service
try:
    from prometheus_client import Counter, Histogram, generate_latest  # type: ignore[import-not-found]

    _PROM_ENABLED = True
except ImportError:
    _PROM_ENABLED = False

    class _NoopMetric:
        def labels(self, *args, **kwargs):
            return self

        def inc(self, *args, **kwargs):
            pass

        def observe(self, *args, **kwargs):
            pass

    Counter = lambda *a, **k: _NoopMetric()  # type: ignore[assignment]
    Histogram = lambda *a, **k: _NoopMetric()  # type: ignore[assignment]

    def generate_latest() -> bytes:  # type: ignore[misc]
        return b"# prometheus_client not installed\n"
from research import get_research_service
from sqlalchemy.orm import Session
from voice import get_voice_service

from .auth import (
    create_access_token,
    decode_access_token,
    hash_password,
    validate_password_strength,
    verify_password,
)
from .db import (
    AgentTraceRecord,
    AuditEventRecord,
    ChatSessionRecord,
    MessageRecord,
    PaperOrderRecord,
    SavedStrategyRecord,
    SessionLocal,
    UserPreferenceRecord,
    UserRecord,
    init_db,
    utc_now,
)

REQUEST_COUNT = Counter("tradepilot_http_requests_total", "Total HTTP requests", ["endpoint", "status"])
AGENT_LATENCY = Histogram("tradepilot_agent_latency_ms", "Agent execution latency in milliseconds")


from .mtf import compute_mtf_analysis
from .timeseries import get_tick_recorder


def _maybe_auto_sync_indstocks_csv() -> None:
    """Sync INDstocks CSV instrument master in a background thread if cache is empty."""
    import threading

    store = get_indstocks_store()
    if not store.configured or len(store._records) > 0:
        return

    def _run():
        try:
            store.sync()
        except Exception:
            pass

    threading.Thread(target=_run, daemon=True).start()


async def _paper_order_trigger_loop() -> None:
    """Continuously watch live WS ticks and auto-execute TP/SL exits & LIMIT fills for paper orders."""
    while True:
        await asyncio.sleep(1.0)
        try:
            hub = get_indstocks_ws_hub()
            ticks = hub._last_tick
            if not ticks or not hub._clients:
                continue

            events: list[dict[str, Any]] = []
            with SessionLocal() as db:
                open_orders = (
                    db.query(PaperOrderRecord)
                    .filter(PaperOrderRecord.status.in_(["executed", "awaiting"]))
                    .all()
                )
                changed = False
                for rec in open_orders:
                    bare = rec.instrument_id.split(":", 1)[1] if ":" in rec.instrument_id else rec.instrument_id
                    t = ticks.get(bare)
                    if not t or t.get("ltp") is None:
                        continue
                    ltp = float(t["ltp"])
                    if ltp <= 0:
                        continue

                    if rec.status == "awaiting":
                        filled = (
                            (rec.side == "BUY" and ltp <= rec.entry_price)
                            or (rec.side == "SELL" and ltp >= rec.entry_price)
                        )
                        if filled:
                            rec.status = "executed"
                            rec.entry_price = ltp
                            rec.updated_at = utc_now()
                            changed = True
                            events.append(
                                {
                                    "type": "order_event",
                                    "event": "limit_filled",
                                    "order_id": rec.order_id,
                                    "side": rec.side,
                                    "symbol": rec.trading_symbol,
                                    "quantity": rec.quantity,
                                    "price": round(ltp, 2),
                                    "message": f"Limit {rec.side} filled: {rec.quantity} {rec.trading_symbol} at ₹{ltp:.2f}",
                                }
                            )
                        continue

                    # Executed position: check Target (TP) and Stop Loss (SL)
                    tp_hit = False
                    sl_hit = False
                    if rec.side == "BUY":
                        if rec.target_price is not None and ltp >= rec.target_price:
                            tp_hit = True
                        elif rec.stop_loss_price is not None and ltp <= rec.stop_loss_price:
                            sl_hit = True
                    else:  # SELL
                        if rec.target_price is not None and ltp <= rec.target_price:
                            tp_hit = True
                        elif rec.stop_loss_price is not None and ltp >= rec.stop_loss_price:
                            sl_hit = True

                    if tp_hit or sl_hit:
                        sign = 1.0 if rec.side == "BUY" else -1.0
                        exit_p = float(rec.target_price if tp_hit else rec.stop_loss_price)  # type: ignore[arg-type]
                        pnl = round((exit_p - rec.entry_price) * rec.quantity * sign, 2)
                        rec.exit_price = exit_p
                        rec.realized_pnl = pnl
                        rec.status = "closed"
                        rec.updated_at = utc_now()
                        u_rec = db.get(UserRecord, rec.user_id)
                        if u_rec is not None:
                            u_rec.paper_balance = round(u_rec.paper_balance + pnl, 2)
                        changed = True
                        kind = "tp_hit" if tp_hit else "sl_hit"
                        label = "Target Hit" if tp_hit else "Stop Loss Hit"
                        pnl_str = f"+₹{pnl:,.2f}" if pnl >= 0 else f"−₹{abs(pnl):,.2f}"
                        events.append(
                            {
                                "type": "order_event",
                                "event": kind,
                                "order_id": rec.order_id,
                                "side": rec.side,
                                "symbol": rec.trading_symbol,
                                "quantity": rec.quantity,
                                "price": round(exit_p, 2),
                                "pnl": pnl,
                                "message": f"{label}: Sold {rec.quantity} {rec.trading_symbol} at ₹{exit_p:.2f} ({pnl_str})",
                            }
                        )

                if changed:
                    db.commit()

            for ev in events:
                for client_ws in list(hub._clients):
                    try:
                        await client_ws.send_json(ev)
                    except Exception:
                        pass
        except asyncio.CancelledError:
            return
        except Exception:
            continue


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    _maybe_auto_sync_indstocks_csv()
    trigger_task = asyncio.create_task(_paper_order_trigger_loop())
    yield
    trigger_task.cancel()


app = FastAPI(
    title="TradePilot AI API",
    version="0.1.0",
    description="NSE Brokerage AI Assistant — Read-Only & Draft-Only Gateway",
    lifespan=lifespan,
)

cors_origins = [
    o.strip()
    for o in os.getenv("CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000").split(",")
    if o.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def get_current_user(
    authorization: str | None = Header(default=None),
    x_user_id: str | None = Header(default=None),
    x_user_role: str | None = Header(default=None),
) -> dict[str, Any]:
    """Resolves authenticated user from Bearer JWT (falls back to local demo trader)."""
    if authorization and authorization.lower().startswith("bearer "):
        tok = authorization[7:].strip()
        claims = decode_access_token(tok)
        if claims and claims.get("sub"):
            return {
                "user_id": str(claims["sub"]),
                "email": claims.get("email"),
                "name": claims.get("name", "Trader"),
                "role": UserRole.TRADER,
            }
    user_id = (x_user_id or "demo-trader").strip()[:64]
    raw_role = (x_user_role or "trader").lower().strip()
    role = UserRole(raw_role) if raw_role in UserRole._value2member_map_ else UserRole.TRADER
    return {"user_id": user_id, "role": role}


def _persist_chat(
    db: Session,
    user_id: str,
    session_id: str,
    user_message: str,
    state: Mapping[str, Any],
) -> None:
    sess = db.get(ChatSessionRecord, session_id)
    now = utc_now()
    if sess is None:
        sess = ChatSessionRecord(
            session_id=session_id,
            user_id=user_id,
            title=user_message[:72],
            account_mode=state.get("account_mode", "paper"),
            created_at=now,
            updated_at=now,
        )
        db.add(sess)
    else:
        sess.updated_at = now

    db.add(MessageRecord(session_id=session_id, role="user", content=user_message, created_at=now))
    db.add(
        MessageRecord(
            session_id=session_id,
            role="assistant",
            content=state.get("response_text", ""),
            cards_json=state.get("response_cards", []),
            sources_json=state.get("source_metadata", []),
            warnings_json=state.get("warnings", []),
            trace_id=state.get("trace_id"),
            created_at=now,
        )
    )
    db.add(
        AgentTraceRecord(
            trace_id=state["trace_id"],
            session_id=session_id,
            user_id=user_id,
            prompt_version=state.get("prompt_version", "v2"),
            intent=state["intent"]["name"],
            tools_json=[r["tool"] for r in state.get("tool_results", [])],
            latency_ms=state.get("latency_ms", 0.0),
            warning_count=len(state.get("warnings", [])),
            error_count=len(state.get("errors", [])),
            created_at=now,
        )
    )
    db.add(
        AuditEventRecord(
            user_id=user_id,
            action="chat.executed",
            resource_id=session_id,
            trace_id=state.get("trace_id"),
            details_json={"intent": state["intent"]["name"], "channel": state.get("channel", "web")},
            created_at=now,
        )
    )
    db.commit()


@app.get("/api/v1/health")
def health():
    md = get_market_data_service()
    reg = get_mcp_registry()
    return {
        "status": "ok",
        "service": "tradepilot-api",
        "mode": "read_only_draft_only",
        "live_orders_enabled": False,
        "market_data": md.health(),
        "llm": get_gemini_client().health(),
        "indmoney_mcp": get_indmoney_client().health(),
        "mcp_tool_count": len(reg.list_tools()),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@app.get("/metrics", response_class=PlainTextResponse)
def prometheus_metrics():
    return PlainTextResponse(generate_latest().decode("utf-8"))


# --- Chat & Sessions ---


@app.post("/api/v1/chat", response_model=AgentChatResponse)
def chat(
    req: AgentChatRequest,
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    agent = get_agent()
    session_id = req.session_id or f"sess-{uuid.uuid4().hex[:10]}"
    state = agent.run(
        user_message=req.message,
        user_id=user["user_id"],
        session_id=session_id,
        account_mode=req.account_mode,
        role=user["role"],
        channel=req.channel,
    )
    _persist_chat(db, user["user_id"], session_id, req.message, state)
    AGENT_LATENCY.observe(state.get("latency_ms", 0.0))
    REQUEST_COUNT.labels(endpoint="chat", status="200").inc()

    return AgentChatResponse(
        session_id=session_id,
        trace_id=state["trace_id"],
        intent=state["intent"]["name"],
        message=state.get("response_text", ""),
        cards=state.get("response_cards", []),
        sources=[SourceAttribution.model_validate(s) for s in state.get("source_metadata", [])],
        warnings=state.get("warnings", []),
        tool_calls=[
            {"tool": r["tool"], "ok": r.get("ok", False), "latency_ms": r.get("latency_ms", 0.0)}
            for r in state.get("tool_results", [])
        ],
        account_mode=req.account_mode,
        latency_ms=state.get("latency_ms", 0.0),
    )


@app.post("/api/v1/chat/stream")
async def chat_stream(
    req: AgentChatRequest,
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    session_id = req.session_id or f"sess-{uuid.uuid4().hex[:10]}"
    agent = get_agent()

    async def event_generator():
        def _fmt(ev: StreamEvent) -> str:
            return f"event: {ev.event.value}\ndata: {ev.model_dump_json()}\n\n"

        yield _fmt(
            StreamEvent(
                event=StreamEventType.AGENT_STATUS,
                session_id=session_id,
                data={"status": "Classifying intent and checking permissions..."},
            )
        )
        await asyncio.sleep(0.02)

        state = agent.run(
            user_message=req.message,
            user_id=user["user_id"],
            session_id=session_id,
            account_mode=req.account_mode,
            role=user["role"],
            channel=req.channel,
        )
        _persist_chat(db, user["user_id"], session_id, req.message, state)

        yield _fmt(
            StreamEvent(
                event=StreamEventType.AGENT_PLAN_SUMMARY,
                session_id=session_id,
                data={"intent": state["intent"]["name"], "steps": [p["tool"] for p in state.get("authorized_plan", [])]},
            )
        )

        for r in state.get("tool_results", []):
            ev_type = StreamEventType.TOOL_COMPLETED if r.get("ok") else StreamEventType.TOOL_FAILED
            yield _fmt(
                StreamEvent(
                    event=ev_type,
                    session_id=session_id,
                    data={"tool": r["tool"], "latency_ms": r.get("latency_ms", 0.0), "ok": r.get("ok", False)},
                )
            )

        for card in state.get("response_cards", []):
            yield _fmt(
                StreamEvent(
                    event=StreamEventType.RESPONSE_CARD,
                    session_id=session_id,
                    data={"card": card},
                )
            )

        for src in state.get("source_metadata", []):
            yield _fmt(
                StreamEvent(
                    event=StreamEventType.RESPONSE_SOURCE,
                    session_id=session_id,
                    data={"source": src},
                )
            )

        yield _fmt(
            StreamEvent(
                event=StreamEventType.RESPONSE_TEXT_DELTA,
                session_id=session_id,
                data={"delta": state.get("response_text", "")},
            )
        )

        yield _fmt(
            StreamEvent(
                event=StreamEventType.RESPONSE_COMPLETED,
                session_id=session_id,
                data={
                    "trace_id": state["trace_id"],
                    "warnings": state.get("warnings", []),
                    "latency_ms": state.get("latency_ms", 0.0),
                },
            )
        )

    return StreamingResponse(event_generator(), media_type="text/event-stream")


@app.get("/api/v1/sessions")
def list_sessions(user: dict[str, Any] = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (
        db.query(ChatSessionRecord)
        .filter(ChatSessionRecord.user_id == user["user_id"])
        .order_by(ChatSessionRecord.updated_at.desc())
        .limit(50)
        .all()
    )
    return [
        {
            "session_id": r.session_id,
            "title": r.title,
            "account_mode": r.account_mode,
            "updated_at": r.updated_at.isoformat(),
        }
        for r in rows
    ]


@app.get("/api/v1/sessions/{session_id}")
def get_session(session_id: str, user: dict[str, Any] = Depends(get_current_user), db: Session = Depends(get_db)):
    sess = db.get(ChatSessionRecord, session_id)
    if sess is None or sess.user_id != user["user_id"]:
        raise HTTPException(status_code=404, detail="Session not found.")
    msgs = (
        db.query(MessageRecord)
        .filter(MessageRecord.session_id == session_id)
        .order_by(MessageRecord.id.asc())
        .all()
    )
    return {
        "session_id": sess.session_id,
        "title": sess.title,
        "account_mode": sess.account_mode,
        "messages": [
            {
                "role": m.role,
                "content": m.content,
                "cards": m.cards_json or [],
                "sources": m.sources_json or [],
                "warnings": m.warnings_json or [],
                "trace_id": m.trace_id,
                "created_at": m.created_at.isoformat(),
            }
            for m in msgs
        ],
    }


@app.get("/api/v1/sessions/{session_id}/events")
def get_session_events(session_id: str, user: dict[str, Any] = Depends(get_current_user), db: Session = Depends(get_db)):
    traces = (
        db.query(AgentTraceRecord)
        .filter(AgentTraceRecord.session_id == session_id, AgentTraceRecord.user_id == user["user_id"])
        .order_by(AgentTraceRecord.created_at.asc())
        .all()
    )
    return [
        {
            "trace_id": t.trace_id,
            "intent": t.intent,
            "tools": t.tools_json,
            "latency_ms": t.latency_ms,
            "prompt_version": t.prompt_version,
            "created_at": t.created_at.isoformat(),
        }
        for t in traces
    ]


# --- Market Data & Derivatives ---


@app.get("/api/v1/instruments/search")
def search_instruments(q: str = Query(default=""), exchange: str = Query(default="NSE")):
    master = get_default_instrument_master()
    return [i.model_dump(mode="json") for i in master.search(q, exchange=exchange)]


@app.get("/api/v1/market/quote/{instrument_id:path}")
def get_quote(instrument_id: str):
    try:
        return get_market_data_service().get_quote(instrument_id).model_dump(mode="json")
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.get("/api/v1/market/depth/{instrument_id:path}")
def get_depth(instrument_id: str):
    try:
        return get_market_data_service().get_market_depth(instrument_id).model_dump(mode="json")
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.get("/api/v1/market/status")
def market_status():
    return get_market_data_service().get_market_status().model_dump(mode="json")


@app.get("/api/v1/derivatives/underlyings")
def get_derivative_underlyings():
    store = get_indstocks_store()
    items = []
    for sym in sorted(store._expiries_by_underlying.keys()):
        exps = store.get_expiries(sym)
        if not exps:
            continue
        if sym in ("NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX", "NIFTYNXT50"):
            category = "Indices"
        elif sym in ("CRUDEOIL", "CRUDEOILM", "GOLD", "GOLDM", "SILVER", "SILVERM", "NATURALGAS", "COPPER", "ZINC", "LEAD", "ALUMINIUM", "ALUMINI", "NICKEL", "MENTHAOIL"):
            category = "Commodities"
        else:
            category = "Stocks"
        items.append({"symbol": sym, "category": category, "lot_size": store.get_lot_size(sym)})
    return items


@app.get("/api/v1/derivatives/expiries/{underlying}")
def get_expiries(underlying: str):
    exps = get_indstocks_store().get_expiries(underlying)
    if exps:
        return exps
    return [d.isoformat() for d in get_default_instrument_master().get_expiries(underlying)]


@app.get("/api/v1/derivatives/option-chain/{underlying}")
def get_option_chain(underlying: str, expiry: str | None = Query(default=None)):
    try:
        exp_date = date.fromisoformat(expiry) if expiry else None
        return get_market_data_service().get_option_chain(underlying, exp_date).model_dump(mode="json")
    except (LookupError, ValueError) as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/v1/strategies/analyze")
def strategies_analyze(req: StrategyRequest):
    return analyze_strategy(req).model_dump(mode="json")


@app.post("/api/v1/strategies/compare")
def strategies_compare(payload: dict[str, Any]):
    underlying = payload.get("underlying", "NIFTY")
    strategy_names = payload.get("strategy_names", ["bull call spread", "bull put spread"])
    expiry = payload.get("expiry")
    expiries = get_default_instrument_master().get_expiries(underlying)
    if not expiries:
        raise HTTPException(status_code=404, detail=f"No expiries for {underlying}")
    chosen = date.fromisoformat(expiry) if expiry else expiries[0]
    spot = get_market_data_service().get_quote(underlying).ltp
    if spot is None:
        raise HTTPException(status_code=503, detail=f"Spot price unavailable for {underlying}")
    lot_size = get_indstocks_store().get_lot_size(underlying)
    strike_step = 100 if underlying.upper() in ("NIFTY", "BANKNIFTY") else 20
    reqs = [build_preset_strategy(n, underlying, chosen, spot, lot_size=lot_size, strike_step=strike_step) for n in strategy_names]
    return compare_strategies(reqs).model_dump(mode="json")


# --- Portfolio (Read-Only) ---


@app.get("/api/v1/portfolio/summary")
def portfolio_summary(
    account_mode: AccountMode = AccountMode.PAPER,
    user: dict[str, Any] = Depends(get_current_user),
):
    summary = get_portfolio_service().get_summary(user["user_id"], account_mode).model_dump(mode="json")
    if get_indmoney_oauth().is_connected:
        live = get_indmoney_client().fetch_portfolio_data()
        summary["indmoney_live"] = bool(live.get("ok"))
        summary["indmoney_data"] = live
        if live.get("ok"):
            summary["source"] = "indmoney_mcp"
            summary["freshness"] = "live"
    else:
        summary["indmoney_live"] = False
        summary["indmoney_data"] = None
    return summary


@app.get("/api/v1/portfolio/positions")
def portfolio_positions(
    account_mode: AccountMode = AccountMode.PAPER,
    user: dict[str, Any] = Depends(get_current_user),
):
    return [p.model_dump(mode="json") for p in get_portfolio_service().get_positions(user["user_id"], account_mode)]


# --- Order Drafts (NO live submission endpoint) ---


@app.get("/api/v1/orders/drafts")
def list_order_drafts(user: dict[str, Any] = Depends(get_current_user)):
    return [d.model_dump(mode="json") for d in get_order_draft_service().list_drafts(user["user_id"])]


@app.post("/api/v1/orders/drafts")
def create_order_draft(
    req: OrderDraftCreateRequest,
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    try:
        draft = get_order_draft_service().create_draft(user["user_id"], req)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    db.add(
        AuditEventRecord(
            user_id=user["user_id"],
            action="order_draft.created",
            resource_id=draft.draft_id,
            details_json={"symbol": draft.trading_symbol, "status": draft.status.value},
        )
    )
    db.commit()
    return draft.model_dump(mode="json")


@app.post("/api/v1/orders/drafts/{draft_id}/validate")
def validate_order_draft(draft_id: str, user: dict[str, Any] = Depends(get_current_user)):
    try:
        return get_order_draft_service().validate_draft(user["user_id"], draft_id).model_dump(mode="json")
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/v1/orders/drafts/{draft_id}/cancel")
def cancel_order_draft(draft_id: str, user: dict[str, Any] = Depends(get_current_user)):
    try:
        return get_order_draft_service().cancel_draft(user["user_id"], draft_id).model_dump(mode="json")
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


# --- Voice ---


@app.post("/api/v1/voice/query", response_model=VoiceQueryResponse)
def voice_query(
    req: VoiceQueryRequest,
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    voice_svc = get_voice_service()
    needs_confirm, prompt = voice_svc.needs_confirmation(req)
    session_id = req.session_id or f"sess-{uuid.uuid4().hex[:10]}"
    if needs_confirm:
        return VoiceQueryResponse(
            session_id=session_id,
            trace_id=f"trc-voice-{uuid.uuid4().hex[:8]}",
            spoken_text=prompt or "Please confirm your request.",
            display_text=prompt or "Please confirm your request.",
            needs_entity_confirmation=True,
            confirmation_prompt=prompt,
        )

    state = get_agent().run(
        user_message=req.transcript,
        user_id=user["user_id"],
        session_id=session_id,
        account_mode=req.account_mode,
        role=user["role"],
        channel="voice",
    )
    _persist_chat(db, user["user_id"], session_id, req.transcript, state)
    spoken = voice_svc.to_spoken_text(state.get("response_text", ""))
    return VoiceQueryResponse(
        session_id=session_id,
        trace_id=state["trace_id"],
        spoken_text=spoken,
        display_text=state.get("response_text", ""),
        cards=state.get("response_cards", []),
        sources=[SourceAttribution.model_validate(s) for s in state.get("source_metadata", [])],
        warnings=state.get("warnings", []),
    )


# --- Preferences ---


@app.get("/api/v1/preferences", response_model=TraderPreferences)
def get_preferences(user: dict[str, Any] = Depends(get_current_user), db: Session = Depends(get_db)):
    row = db.get(UserPreferenceRecord, user["user_id"])
    if row is None:
        return TraderPreferences(user_id=user["user_id"])
    return TraderPreferences(
        user_id=row.user_id,
        preferred_language=row.preferred_language,
        preferred_response_detail=row.preferred_response_detail,  # type: ignore[arg-type]
        preferred_instruments=row.preferred_instruments,
        preferred_watchlists=row.preferred_watchlists,
        preferred_chart_interval=row.preferred_chart_interval,
        preferred_display_units=row.preferred_display_units,  # type: ignore[arg-type]
        voice_enabled=row.voice_enabled,
        saved_workflows=row.saved_workflows,
        updated_at=row.updated_at,
    )


@app.put("/api/v1/preferences", response_model=TraderPreferences)
def update_preferences(
    update: TraderPreferencesUpdate,
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    row = db.get(UserPreferenceRecord, user["user_id"])
    if row is None:
        row = UserPreferenceRecord(user_id=user["user_id"])
        db.add(row)
    for field, value in update.model_dump(exclude_none=True).items():
        setattr(row, field, value)
    row.updated_at = utc_now()
    db.commit()
    db.refresh(row)
    return TraderPreferences(
        user_id=row.user_id,
        preferred_language=row.preferred_language,
        preferred_response_detail=row.preferred_response_detail,  # type: ignore[arg-type]
        preferred_instruments=row.preferred_instruments,
        preferred_watchlists=row.preferred_watchlists,
        preferred_chart_interval=row.preferred_chart_interval,
        preferred_display_units=row.preferred_display_units,  # type: ignore[arg-type]
        voice_enabled=row.voice_enabled,
        saved_workflows=row.saved_workflows,
        updated_at=row.updated_at,
    )


# --- Operations / Admin / Simulation ---


@app.get("/api/v1/ops/status")
def ops_status(db: Session = Depends(get_db)):
    reg = get_mcp_registry()
    traces = (
        db.query(AgentTraceRecord).order_by(AgentTraceRecord.created_at.desc()).limit(20).all()
    )
    return {
        "market_data": get_market_data_service().health(),
        "mcp_tools": reg.list_tools(),
        "mcp_metrics": reg.call_metrics,
        "recent_traces": [
            {
                "trace_id": t.trace_id,
                "intent": t.intent,
                "tools": t.tools_json,
                "latency_ms": t.latency_ms,
                "prompt_version": t.prompt_version,
                "warning_count": t.warning_count,
                "created_at": t.created_at.isoformat(),
            }
            for t in traces
        ],
        "safety_boundary": {
            "live_orders_enabled": False,
            "account_mode_default": "paper",
            "read_only_and_draft_only": True,
        },
    }


@app.post("/api/v1/ops/simulate-outage")
def toggle_primary_outage(payload: dict[str, Any]):
    outage = bool(payload.get("outage", False))
    get_market_data_service().set_primary_outage(outage)
    return {"primary_outage_simulated": outage, "market_data": get_market_data_service().health()}


@app.get("/api/v1/research/summary")
def research_summary(q: str = Query(...), symbol: str | None = Query(default=None)):
    return get_research_service().summarize(q, symbol=symbol).model_dump(mode="json")


# --- INDmoney MCP Bridge & OAuth 2.0 PKCE (Read-Only) ---


@app.get("/api/v1/mcp/indmoney/status")
def indmoney_status():
    return {
        **get_indmoney_client().health(),
        "oauth": get_indmoney_oauth().status(),
    }


@app.get("/api/v1/mcp/indmoney/login")
def indmoney_login(redirect: bool = Query(default=True)):
    try:
        res = get_indmoney_oauth().start_login()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    if redirect:
        return RedirectResponse(url=res["auth_url"])
    return res


@app.get("/api/v1/mcp/indmoney/callback")
def indmoney_callback(
    code: str | None = Query(default=None),
    state: str | None = Query(default=None),
    error: str | None = Query(default=None),
):
    frontend_url = os.getenv("FRONTEND_URL", "http://localhost:3000").rstrip("/")
    if error:
        return RedirectResponse(url=f"{frontend_url}/?indmoney=error&reason={error}")
    if not code or not state:
        raise HTTPException(status_code=400, detail="Missing OAuth code or state parameter.")
    res = get_indmoney_oauth().handle_callback(state=state, code=code)
    if not res.get("ok"):
        return RedirectResponse(url=f"{frontend_url}/?indmoney=error&reason=token_exchange_failed")
    # Also sync token onto HTTP client dynamically
    get_indmoney_client().token = get_indmoney_oauth().get_access_token() or ""
    return RedirectResponse(url=f"{frontend_url}/?indmoney=connected")


@app.post("/api/v1/mcp/indmoney/logout")
def indmoney_logout():
    get_indmoney_oauth().disconnect()
    get_indmoney_client().token = ""
    return {"ok": True, "connected": False}


@app.get("/api/v1/mcp/indmoney/tools")
def indmoney_list_tools():
    return get_indmoney_client().list_tools()


@app.get("/api/v1/mcp/indmoney/portfolio")
def indmoney_portfolio():
    return get_indmoney_client().fetch_portfolio_data()


@app.post("/api/v1/mcp/indmoney/call")
def indmoney_call_tool(payload: dict[str, Any]):
    tool_name = str(payload.get("tool_name", "")).strip()
    if not tool_name:
        raise HTTPException(status_code=400, detail="tool_name is required.")
    arguments = payload.get("arguments") or {}
    return get_indmoney_client().call_readonly_tool(tool_name, arguments)


# --- INDstocks Instrument Master CSV & Real-Time WebSocket Streaming ---


@app.get("/api/v1/indstocks/status")
def indstocks_status():
    return get_indstocks_store().status()


@app.post("/api/v1/indstocks/auth/totp")
def indstocks_generate_token_totp(payload: dict[str, Any]):
    totp = str(payload.get("totp", "")).strip()
    mpin = str(payload.get("mpin", "")).strip() or None
    client_id = str(payload.get("client_id", "")).strip() or None
    if not totp:
        raise HTTPException(status_code=400, detail="6-digit 'totp' is required.")
    res = get_indstocks_store().generate_token_totp(totp=totp, mpin=mpin, client_id=client_id)
    if not res.get("ok"):
        raise HTTPException(status_code=res.get("status_code", 400), detail=res.get("error", "Token generation failed."))
    get_indstocks_ws_hub().reset_for_new_token()
    _maybe_auto_sync_indstocks_csv()
    return res


@app.post("/api/v1/indstocks/instruments/sync")
def indstocks_sync_instruments(payload: dict[str, Any] | None = None):
    sources = (payload or {}).get("sources")
    return get_indstocks_store().sync(sources=sources)


@app.get("/api/v1/indstocks/instruments/search")
def indstocks_search_instruments(
    q: str = Query(default=""),
    segment: str | None = Query(default=None),
    limit: int = Query(default=25, ge=1, le=100),
):
    return {
        "query": q,
        "status": get_indstocks_store().status(),
        "results": get_indstocks_store().search(q, segment=segment, limit=limit),
    }


@app.get("/api/v1/indstocks/commodities/underlyings")
def indstocks_commodity_underlyings():
    items = get_indstocks_store().list_commodity_underlyings()
    return {"underlyings": items}


@app.get("/api/v1/indstocks/commodities")
def indstocks_commodities(
    underlying: str = Query(default="GOLD"),
    month: str | None = Query(default=None),
    limit: int = Query(default=60, ge=1, le=200),
):
    return get_indstocks_store().get_commodities(underlying=underlying, month=month, limit_per_type=limit)


@app.get("/api/v1/indstocks/historical")
def indstocks_historical(
    ws_token: str = Query(...),
    interval: str = Query(default="15minute"),
    days: int = Query(default=5, ge=1, le=365),
    before_ts: int | None = Query(default=None),
):
    return get_indstocks_store().get_historical_candles(
        ws_token=ws_token, interval=interval, days=days, before_ts=before_ts
    )


@app.get("/api/v1/indstocks/mtf-analysis")
def indstocks_mtf_analysis(symbol: str = Query(...)):
    return compute_mtf_analysis(symbol)


@app.get("/api/v1/indstocks/lot-size")
def indstocks_lot_size(q: str = Query(...)):
    lot_size = get_indstocks_store().get_lot_size(q)
    return {"symbol": q, "lot_size": lot_size}


@app.get("/api/v1/indstocks/underlying-book")
def indstocks_underlying_book(ws_token: str = Query(...)):
    info = get_indstocks_store().resolve_underlying_book_token(ws_token)
    return {"found": info is not None, "underlying": info}


@app.get("/api/v1/indstocks/ws/stats")
def indstocks_ws_stats():
    return get_indstocks_ws_hub().stats()


@app.post("/api/v1/indstocks/ws/disconnect")
async def indstocks_ws_disconnect():
    await get_indstocks_ws_hub().disconnect_all()
    return {"ok": True, "message": "All upstream WebSocket connections closed."}


@app.post("/api/v1/indstocks/auth/token")
def indstocks_set_token(payload: dict[str, Any]):
    import time as _time
    import httpx as _httpx
    import jwt as _jwt

    tok = str(payload.get("access_token") or "").strip()
    if not tok:
        raise HTTPException(status_code=400, detail="Access token is required.")
    if any(ch.isspace() for ch in tok):
        raise HTTPException(
            status_code=400,
            detail="Invalid access token format. Token must not contain spaces.",
        )

    # Fast local JWT structure & expiry check via PyJWT (signature still verified live with INDstocks)
    if tok.count(".") == 2:
        try:
            claims = _jwt.decode(tok, options={"verify_signature": False})
        except _jwt.PyJWTError as exc:
            raise HTTPException(status_code=400, detail=f"Invalid JWT access token: {exc}") from exc
        exp = claims.get("exp")
        if isinstance(exp, (int, float)) and exp <= _time.time():
            raise HTTPException(
                status_code=401,
                detail="Access token has already expired. Generate a fresh INDstocks access token.",
            )
    elif len(tok) < 20:
        raise HTTPException(
            status_code=400,
            detail="Invalid access token format. Paste a valid INDstocks access token.",
        )

    store = get_indstocks_store()
    # Verify the token live against INDstocks before accepting it
    end_ms = int(_time.time() * 1000)
    start_ms = end_ms - (3 * 86_400_000)
    verify_url = (
        f"{store.api_base}/market/historical/1day"
        f"?scrip-codes=NIDX_40000001&start_time={start_ms}&end_time={end_ms}"
    )
    try:
        with _httpx.Client(timeout=10.0) as client:
            resp = client.get(verify_url, headers={"Authorization": tok})
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Could not verify access token with INDstocks: {exc}",
        ) from exc

    if resp.status_code >= 400:
        detail = resp.text[:300] or f"Invalid or expired access token (HTTP {resp.status_code})."
        raise HTTPException(status_code=401 if resp.status_code in (401, 403) else resp.status_code, detail=detail)
    try:
        body = resp.json()
        if isinstance(body, dict) and body.get("success") is False:
            raise HTTPException(status_code=401, detail=resp.text[:300] or "Access token rejected by INDstocks.")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=401, detail="Access token verification failed: unexpected response from INDstocks.")

    store.access_token = tok
    if payload.get("client_id"):
        store.client_id = str(payload["client_id"]).strip()
    if payload.get("mpin"):
        os.environ["INDSTOCKS_MPIN"] = str(payload["mpin"]).strip()
    get_indstocks_ws_hub().reset_for_new_token()
    _maybe_auto_sync_indstocks_csv()
    return {"ok": True, "message": "Access token verified and applied. Reconnect Live Feed to stream.", "status": store.status()}


@app.get("/api/v1/timeseries/status")
def timeseries_status():
    return get_tick_recorder().status()


@app.get("/api/v1/timeseries/ticks")
def timeseries_ticks(instrument: str = Query(...), limit: int = Query(default=200, ge=1, le=1000)):
    return {"instrument": instrument, "ticks": get_tick_recorder().query_ticks(instrument, limit=limit)}


@app.get("/api/v1/timeseries/ohlcv")
def timeseries_ohlcv(
    instrument: str = Query(...),
    bucket: str = Query(default="1m"),
    limit: int = Query(default=200, ge=1, le=1000),
):
    return {
        "instrument": instrument,
        "bucket": bucket,
        "candles": get_tick_recorder().query_ohlcv(instrument, bucket=bucket, limit=limit),
    }


# --- Simple Email/Password Auth (Local DB) ---


@app.post("/api/v1/auth/register")
def auth_register(payload: dict[str, Any], db: Session = Depends(get_db)):
    email = str(payload.get("email", "")).strip().lower()
    password = str(payload.get("password", ""))
    name = str(payload.get("name", "")).strip() or email.split("@")[0]
    if not email or "@" not in email:
        raise HTTPException(status_code=400, detail="Valid email is required.")
    pw_err = validate_password_strength(password)
    if pw_err:
        raise HTTPException(status_code=400, detail=pw_err)
    existing = db.query(UserRecord).filter(UserRecord.email == email).first()
    if existing is not None:
        raise HTTPException(status_code=409, detail="Email is already registered.")
    user_id = f"usr-{uuid.uuid4().hex[:10]}"
    rec = UserRecord(
        user_id=user_id,
        email=email,
        name=name,
        password_hash=hash_password(password),
        paper_balance=1000000.0,
    )
    db.add(rec)
    db.commit()
    token = create_access_token(user_id, email, name)
    return {
        "ok": True,
        "token": token,
        "user": {"user_id": user_id, "email": email, "name": name, "paper_balance": rec.paper_balance},
    }


@app.post("/api/v1/auth/login")
def auth_login(payload: dict[str, Any], db: Session = Depends(get_db)):
    email = str(payload.get("email", "")).strip().lower()
    password = str(payload.get("password", ""))
    rec = db.query(UserRecord).filter(UserRecord.email == email).first()
    if rec is None or not verify_password(password, rec.password_hash):
        raise HTTPException(status_code=401, detail="Invalid email or password.")
    token = create_access_token(rec.user_id, rec.email, rec.name)
    return {
        "ok": True,
        "token": token,
        "user": {"user_id": rec.user_id, "email": rec.email, "name": rec.name, "paper_balance": rec.paper_balance},
    }


@app.get("/api/v1/auth/me")
def auth_me(user: dict[str, Any] = Depends(get_current_user), db: Session = Depends(get_db)):
    rec = db.get(UserRecord, user["user_id"])
    return {
        "user_id": user["user_id"],
        "email": rec.email if rec else user.get("email", "demo@tradepilot.local"),
        "name": rec.name if rec else user.get("name", "Demo Trader"),
        "paper_balance": rec.paper_balance if rec else 1000000.0,
        "authenticated": rec is not None,
    }


# --- DB-Persisted Paper Orders & Live P&L ---


def _serialize_paper_order(
    row: PaperOrderRecord,
    md,
    quote_cache: dict[str, tuple[float, str]] | None = None,
) -> dict[str, Any]:
    ltp = row.exit_price if row.status == "closed" and row.exit_price is not None else row.entry_price
    source = "paper_db"
    if row.status == "executed":
        inst = row.instrument_id
        if quote_cache is not None and inst in quote_cache:
            ltp, source = quote_cache[inst]
        else:
            # Prefer in-memory singleton WS tick cache before hitting REST/historical
            bare = inst.split(":", 1)[1] if ":" in inst else inst
            ws_tick = get_indstocks_ws_hub()._last_tick.get(bare)
            if ws_tick and ws_tick.get("ltp") is not None:
                ltp = float(ws_tick["ltp"])
                source = "indstocks_ws"
            else:
                try:
                    q = md.get_quote(inst)
                    if q.ltp is not None:
                        ltp = float(q.ltp)
                        source = q.source
                except Exception:
                    pass
            if quote_cache is not None:
                quote_cache[inst] = (ltp, source)
    sign = 1.0 if row.side == "BUY" else -1.0
    unrealized = round((ltp - row.entry_price) * row.quantity * sign, 2) if row.status == "executed" else 0.0
    return {
        "order_id": row.order_id,
        "instrument_id": row.instrument_id,
        "trading_symbol": row.trading_symbol,
        "side": row.side,
        "order_type": row.order_type,
        "quantity": row.quantity,
        "entry_price": round(row.entry_price, 2),
        "ltp": round(ltp, 2),
        "target_price": row.target_price,
        "stop_loss_price": row.stop_loss_price,
        "exit_price": row.exit_price,
        "unrealized_pnl": unrealized,
        "realized_pnl": round(row.realized_pnl, 2),
        "status": row.status,
        "source": source,
        "created_at": row.created_at.isoformat(),
        "updated_at": row.updated_at.isoformat(),
    }


@app.get("/api/v1/paper/orders")
def list_paper_orders(
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rows = (
        db.query(PaperOrderRecord)
        .filter(PaperOrderRecord.user_id == user["user_id"])
        .order_by(PaperOrderRecord.created_at.desc())
        .all()
    )
    md = get_market_data_service()
    quote_cache: dict[str, tuple[float, str]] = {}
    orders = [_serialize_paper_order(r, md, quote_cache=quote_cache) for r in rows]
    total_unrealized = round(sum(o["unrealized_pnl"] for o in orders if o["status"] == "executed"), 2)
    total_realized = round(sum(o["realized_pnl"] for o in orders), 2)
    user_rec = db.get(UserRecord, user["user_id"])
    return {
        "orders": orders,
        "summary": {
            "paper_balance": round(user_rec.paper_balance, 2) if user_rec else 1000000.0,
            "total_unrealized_pnl": total_unrealized,
            "total_realized_pnl": total_realized,
            "total_pnl": round(total_unrealized + total_realized, 2),
            "executed_count": sum(1 for o in orders if o["status"] == "executed"),
            "awaiting_count": sum(1 for o in orders if o["status"] == "awaiting"),
            "cancelled_count": sum(1 for o in orders if o["status"] == "cancelled"),
            "closed_count": sum(1 for o in orders if o["status"] == "closed"),
        },
    }


@app.post("/api/v1/paper/orders")
def create_paper_order(
    payload: dict[str, Any],
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    instrument_id = str(payload.get("instrument_id", "")).strip()
    trading_symbol = str(payload.get("trading_symbol", instrument_id)).strip()
    side = str(payload.get("side", "BUY")).upper().strip()
    order_type = str(payload.get("order_type", "MARKET")).upper().strip()
    quantity = int(payload.get("quantity", 1))
    if not instrument_id or side not in ("BUY", "SELL") or quantity <= 0:
        raise HTTPException(status_code=400, detail="Invalid paper order parameters.")

    md = get_market_data_service()
    price = payload.get("price")
    entry_price: float | None = float(price) if price is not None and str(price).strip() != "" else None
    if order_type == "MARKET" or entry_price is None:
        try:
            q = md.get_quote(instrument_id)
            if q.ltp is not None:
                entry_price = float(q.ltp)
        except Exception:
            pass
    if entry_price is None or entry_price <= 0:
        raise HTTPException(status_code=400, detail="Could not resolve live entry price; supply 'price'.")

    tp = payload.get("target_price")
    sl = payload.get("stop_loss_price")
    status = "executed" if order_type == "MARKET" else "awaiting"
    if status == "executed":
        existing = (
            db.query(PaperOrderRecord)
            .filter(
                PaperOrderRecord.user_id == user["user_id"],
                PaperOrderRecord.instrument_id == instrument_id,
                PaperOrderRecord.side == side,
                PaperOrderRecord.status == "executed",
            )
            .order_by(PaperOrderRecord.created_at.desc())
            .first()
        )
        if existing is not None:
            new_qty = existing.quantity + quantity
            new_avg = round(
                ((existing.entry_price * existing.quantity) + (entry_price * quantity)) / new_qty,
                2,
            )
            existing.quantity = new_qty
            existing.entry_price = new_avg
            if tp not in (None, ""):
                existing.target_price = float(tp)
            if sl not in (None, ""):
                existing.stop_loss_price = float(sl)
            existing.updated_at = utc_now()
            db.commit()
            db.refresh(existing)
            result = _serialize_paper_order(existing, md)
            result["averaged"] = True
            return result
    rec = PaperOrderRecord(
        order_id=f"po-{uuid.uuid4().hex[:10]}",
        user_id=user["user_id"],
        instrument_id=instrument_id,
        trading_symbol=trading_symbol,
        side=side,
        order_type=order_type,
        quantity=quantity,
        entry_price=entry_price,
        target_price=float(tp) if tp not in (None, "") else None,
        stop_loss_price=float(sl) if sl not in (None, "") else None,
        status=status,
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)
    return _serialize_paper_order(rec, md)


@app.patch("/api/v1/paper/orders/{order_id}")
def update_paper_order_levels(
    order_id: str,
    payload: dict[str, Any],
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rec = db.get(PaperOrderRecord, order_id)
    if rec is None or rec.user_id != user["user_id"]:
        raise HTTPException(status_code=404, detail="Order not found.")
    if "target_price" in payload:
        tp = payload["target_price"]
        rec.target_price = float(tp) if tp not in (None, "") else None
    if "stop_loss_price" in payload:
        sl = payload["stop_loss_price"]
        rec.stop_loss_price = float(sl) if sl not in (None, "") else None
    if "status" in payload and payload["status"] in ("executed", "awaiting", "cancelled", "closed"):
        rec.status = payload["status"]
    rec.updated_at = utc_now()
    db.commit()
    db.refresh(rec)
    return _serialize_paper_order(rec, get_market_data_service())


@app.post("/api/v1/paper/orders/{order_id}/cancel")
def cancel_or_close_paper_order(
    order_id: str,
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rec = db.get(PaperOrderRecord, order_id)
    if rec is None or rec.user_id != user["user_id"]:
        raise HTTPException(status_code=404, detail="Order not found.")
    md = get_market_data_service()
    if rec.status == "executed":
        # Close active position at live price and lock in realized P&L
        exit_p = rec.entry_price
        try:
            q = md.get_quote(rec.instrument_id)
            if q.ltp is not None:
                exit_p = float(q.ltp)
        except Exception:
            pass
        sign = 1.0 if rec.side == "BUY" else -1.0
        rec.exit_price = exit_p
        rec.realized_pnl = round((exit_p - rec.entry_price) * rec.quantity * sign, 2)
        rec.status = "closed"
        u_rec = db.get(UserRecord, user["user_id"])
        if u_rec is not None:
            u_rec.paper_balance = round(u_rec.paper_balance + rec.realized_pnl, 2)
    else:
        rec.status = "cancelled"
    rec.updated_at = utc_now()
    db.commit()
    db.refresh(rec)
    return _serialize_paper_order(rec, md)


# --- DB-Persisted Strategy Builder & Historical Backtest ---


@app.get("/api/v1/paper/strategies")
def list_saved_strategies(
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rows = (
        db.query(SavedStrategyRecord)
        .filter(SavedStrategyRecord.user_id == user["user_id"])
        .order_by(SavedStrategyRecord.created_at.desc())
        .all()
    )
    return [
        {
            "strategy_id": r.strategy_id,
            "name": r.name,
            "underlying": r.underlying,
            "legs": r.legs_json,
            "analysis": r.analysis_json,
            "backtest": r.backtest_json,
            "created_at": r.created_at.isoformat(),
        }
        for r in rows
    ]


@app.post("/api/v1/paper/strategies")
def save_and_backtest_strategy(
    payload: dict[str, Any],
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    from decimal import Decimal
    from contracts import OptionType, OrderSide, StrategyLeg

    name = str(payload.get("name", "Custom Strategy")).strip()
    underlying = str(payload.get("underlying", "NIFTY")).upper().strip()
    expiry_str = str(payload.get("expiry") or date.today().isoformat())
    legs_raw = payload.get("legs") or []
    if not legs_raw:
        raise HTTPException(status_code=400, detail="Add at least one leg.")

    md = get_market_data_service()
    spot_dec = Decimal(str(payload.get("spot_price") or 0))
    if spot_dec <= 0:
        q = md.get_quote(underlying)
        spot_dec = q.ltp or Decimal("25000")

    default_lot_size = get_indstocks_store().get_lot_size(underlying)
    legs: list[StrategyLeg] = []
    for idx, lr in enumerate(legs_raw):
        opt_raw = (lr.get("option_type") or "").upper().strip()
        qty = int(lr.get("quantity") or default_lot_size)
        legs.append(
            StrategyLeg(
                instrument_id=f"{underlying}-LEG-{idx + 1}",
                symbol=f"{underlying} {lr.get('strike', '')} {opt_raw}".strip(),
                side=OrderSide(str(lr.get("side", "BUY")).upper()),
                quantity=qty,
                lot_size=int(lr.get("lot_size") or default_lot_size),
                entry_price=Decimal(str(lr.get("entry_price", 100))),
                option_type=OptionType(opt_raw) if opt_raw in ("CE", "PE") else None,
                strike=Decimal(str(lr["strike"])) if lr.get("strike") not in (None, "") else None,
            )
        )

    req = StrategyRequest(
        name=name,
        underlying=underlying,
        expiry=date.fromisoformat(expiry_str),
        spot_price=spot_dec,
        legs=legs,
    )
    analysis = analyze_strategy(req).model_dump(mode="json")

    # Simple deterministic historical replay backtest on real INDstocks 1D candles (90d)
    bt_result: dict[str, Any] = {"ok": False, "note": "Insufficient historical candles for backtest."}
    try:
        store = get_indstocks_store()
        tok = store.resolve_ws_token(underlying)
        hist = store.get_historical_candles(tok, interval="1day", days=90)
        candles = hist.get("candles") or []
        if len(candles) >= 10:
            # Measure strategy expiry P&L across rolling 5-day moves in real historical data
            pnl_samples: list[float] = []
            net_delta = float((analysis.get("greeks") or {}).get("delta") or 0)
            for i in range(5, len(candles)):
                ret = (candles[i]["close"] - candles[i - 5]["close"]) / max(candles[i - 5]["close"], 1)
                est_move = float(spot_dec) * ret
                # Use piecewise expiry curve interpolation from analysis
                curve = analysis.get("payoff_curve") or []
                target_price = float(spot_dec) + est_move
                closest = min(curve, key=lambda pt: abs(float(pt["underlying_price"]) - target_price)) if curve else None
                sample_pnl = float(closest["pnl"]) if closest else est_move * net_delta
                pnl_samples.append(round(sample_pnl, 2))
            wins = sum(1 for p in pnl_samples if p > 0)
            total_bt = round(sum(pnl_samples), 2)
            cum = 0.0
            peak = 0.0
            max_dd = 0.0
            for p in pnl_samples:
                cum += p
                peak = max(peak, cum)
                max_dd = min(max_dd, cum - peak)
            bt_result = {
                "ok": True,
                "windows_tested": len(pnl_samples),
                "win_rate_pct": round((wins / max(len(pnl_samples), 1)) * 100, 1),
                "avg_window_pnl": round(total_bt / max(len(pnl_samples), 1), 2),
                "max_drawdown": round(max_dd, 2),
                "best_pnl": round(max(pnl_samples), 2),
                "worst_pnl": round(min(pnl_samples), 2),
                "note": "Rolling 5-day replay over real INDstocks 1D candles (simulated fills, excludes brokerage/taxes).",
            }
    except Exception:
        pass

    should_save = bool(payload.get("save", True))
    if not should_save:
        return {
            "strategy_id": None,
            "saved": False,
            "name": name,
            "underlying": underlying,
            "expiry": expiry_str,
            "legs": [l.model_dump(mode="json") for l in legs],
            "analysis": analysis,
            "backtest": bt_result,
        }

    sid = f"st-{uuid.uuid4().hex[:10]}"
    rec = SavedStrategyRecord(
        strategy_id=sid,
        user_id=user["user_id"],
        name=name,
        underlying=underlying,
        legs_json=[l.model_dump(mode="json") for l in legs],
        analysis_json=analysis,
        backtest_json=bt_result,
    )
    db.add(rec)
    db.commit()
    return {
        "strategy_id": sid,
        "saved": True,
        "name": name,
        "underlying": underlying,
        "expiry": expiry_str,
        "legs": rec.legs_json,
        "analysis": analysis,
        "backtest": bt_result,
        "created_at": rec.created_at.isoformat(),
    }


@app.delete("/api/v1/paper/strategies/{strategy_id}")
def delete_saved_strategy(
    strategy_id: str,
    user: dict[str, Any] = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rec = db.get(SavedStrategyRecord, strategy_id)
    if rec is None or rec.user_id != user["user_id"]:
        raise HTTPException(status_code=404, detail="Strategy not found.")
    db.delete(rec)
    db.commit()
    return {"ok": True}


@app.websocket("/api/v1/ws/prices")
async def ws_prices(websocket: WebSocket):
    """Browser WebSocket endpoint backed by the singleton INDstocksWSHub connection pool."""
    await websocket.accept()
    store = get_indstocks_store()
    token = store._token()

    if token:
        hub = get_indstocks_ws_hub()
        await hub.register_client(websocket, store.ws_url, token)
        try:
            while True:
                raw = await websocket.receive_text()
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                action = str(msg.get("action", "")).lower()
                insts = msg.get("instruments") or []
                mode = str(msg.get("mode", "full")).lower()
                level = int(msg.get("level", 0) or 0)
                if action == "subscribe":
                    await hub.subscribe(websocket, insts, mode=mode, level=level)
                elif action == "unsubscribe":
                    await hub.unsubscribe(websocket, insts)
        except WebSocketDisconnect:
            pass
        finally:
            await hub.unregister_client(websocket)
        return

    # Clearly labeled simulated stream when INDSTOCKS_ACCESS_TOKEN is not configured
    subscribed: set[str] = {"NIDX:26000", "NSE:2885"}
    await websocket.send_json(
        {
            "type": "status",
            "source": "simulated_stream",
            "freshness": "delayed",
            "connected": True,
            "note": "Set INDSTOCKS_ACCESS_TOKEN in .env for live wss://ws-prices.indstocks.com ticks.",
        }
    )
    sender = asyncio.create_task(stream_simulated_ticks(subscribed, websocket.send_json))
    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            action = str(msg.get("action", "")).lower()
            insts = msg.get("instruments") or []
            if action == "subscribe":
                for i in insts:
                    if i:
                        subscribed.add(str(i))
            elif action == "unsubscribe":
                for i in insts:
                    subscribed.discard(str(i))
    except WebSocketDisconnect:
        pass
    finally:
        sender.cancel()
