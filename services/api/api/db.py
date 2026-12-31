"""SQLAlchemy ORM models for TradePilot AI persistence (SQLite default, PostgreSQL ready).

Covers the core tables described in Section 16 of the architecture blueprint.
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone

from sqlalchemy import JSON, Boolean, DateTime, Float, Index, Integer, String, Text, create_engine, text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

logger = logging.getLogger(__name__)

DATABASE_URL = os.getenv("DATABASE_URL", "sqlite:///./tradepilot.db")
# A bare postgresql:// URL selects psycopg2; this project installs psycopg 3.
if DATABASE_URL.startswith("postgresql://"):
    DATABASE_URL = DATABASE_URL.replace("postgresql://", "postgresql+psycopg://", 1)
_connect_args = {"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else {}

engine = create_engine(DATABASE_URL, connect_args=_connect_args, future=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


class ChatSessionRecord(Base):
    __tablename__ = "sessions"

    session_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    title: Mapped[str] = mapped_column(String(200), default="New Trading Session")
    account_mode: Mapped[str] = mapped_column(String(32), default="paper")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class MessageRecord(Base):
    __tablename__ = "messages"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    session_id: Mapped[str] = mapped_column(String(64), index=True)
    role: Mapped[str] = mapped_column(String(16))  # user | assistant
    content: Mapped[str] = mapped_column(Text)
    cards_json: Mapped[list | None] = mapped_column(JSON, default=list)
    sources_json: Mapped[list | None] = mapped_column(JSON, default=list)
    warnings_json: Mapped[list | None] = mapped_column(JSON, default=list)
    trace_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class UserPreferenceRecord(Base):
    __tablename__ = "user_preferences"

    user_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    preferred_language: Mapped[str] = mapped_column(String(16), default="en-IN")
    preferred_response_detail: Mapped[str] = mapped_column(String(16), default="standard")
    preferred_instruments: Mapped[list] = mapped_column(JSON, default=lambda: ["NIFTY", "RELIANCE", "TCS"])
    preferred_watchlists: Mapped[list] = mapped_column(JSON, default=lambda: ["Default NSE"])
    preferred_chart_interval: Mapped[str] = mapped_column(String(16), default="5m")
    preferred_display_units: Mapped[str] = mapped_column(String(16), default="INR")
    voice_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    saved_workflows: Mapped[list] = mapped_column(
        JSON,
        default=lambda: [
            "NIFTY nearest option chain",
            "Compare bull call vs bull put spread",
            "Summarise my paper portfolio",
        ],
    )
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class AuditEventRecord(Base):
    __tablename__ = "audit_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    action: Mapped[str] = mapped_column(String(64), index=True)
    resource_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    trace_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    details_json: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class AgentTraceRecord(Base):
    __tablename__ = "agent_traces"

    trace_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64), index=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    prompt_version: Mapped[str] = mapped_column(String(64))
    intent: Mapped[str] = mapped_column(String(64))
    tools_json: Mapped[list] = mapped_column(JSON, default=list)
    latency_ms: Mapped[float] = mapped_column(Float, default=0.0)
    warning_count: Mapped[int] = mapped_column(Integer, default=0)
    error_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class UserRecord(Base):
    __tablename__ = "users"

    user_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    email: Mapped[str] = mapped_column(String(180), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(120), default="Trader")
    password_hash: Mapped[str] = mapped_column(String(256))
    paper_balance: Mapped[float] = mapped_column(Float, default=1000000.0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class PaperOrderRecord(Base):
    __tablename__ = "paper_orders"

    order_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    instrument_id: Mapped[str] = mapped_column(String(64), index=True)
    trading_symbol: Mapped[str] = mapped_column(String(120))
    side: Mapped[str] = mapped_column(String(8))  # BUY | SELL
    order_type: Mapped[str] = mapped_column(String(16), default="MARKET")  # MARKET | LIMIT
    quantity: Mapped[int] = mapped_column(Integer)
    entry_price: Mapped[float] = mapped_column(Float)
    target_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    stop_loss_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    exit_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    realized_pnl: Mapped[float] = mapped_column(Float, default=0.0)
    status: Mapped[str] = mapped_column(String(24), default="executed")  # executed | awaiting | cancelled | closed
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class SavedStrategyRecord(Base):
    __tablename__ = "saved_strategies"

    strategy_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    name: Mapped[str] = mapped_column(String(160))
    underlying: Mapped[str] = mapped_column(String(32))
    legs_json: Mapped[list] = mapped_column(JSON, default=list)
    analysis_json: Mapped[dict] = mapped_column(JSON, default=dict)
    backtest_json: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class MarketTickRecord(Base):
    __tablename__ = "market_ticks"
    __table_args__ = (Index("ix_market_ticks_instrument_ts", "instrument_id", "ts"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, index=True)
    instrument_id: Mapped[str] = mapped_column(String(64), index=True)
    ltp: Mapped[float | None] = mapped_column(Float, nullable=True)
    bid: Mapped[float | None] = mapped_column(Float, nullable=True)
    ask: Mapped[float | None] = mapped_column(Float, nullable=True)
    volume: Mapped[float | None] = mapped_column(Float, nullable=True)
    oi: Mapped[float | None] = mapped_column(Float, nullable=True)
    source: Mapped[str] = mapped_column(String(32), default="indstocks_ws")


def is_timescaledb_enabled() -> bool:
    return _TIMESCALEDB_ACTIVE


_TIMESCALEDB_ACTIVE = False


def init_db() -> None:
    global _TIMESCALEDB_ACTIVE
    Base.metadata.create_all(bind=engine)
    if engine.dialect.name == "postgresql":
        try:
            with engine.begin() as conn:
                conn.execute(text("CREATE EXTENSION IF NOT EXISTS timescaledb"))
                is_hypertable = conn.execute(
                    text(
                        "SELECT 1 FROM timescaledb_information.hypertables "
                        "WHERE hypertable_schema = current_schema() AND hypertable_name = 'market_ticks'"
                    )
                ).first()
                if not is_hypertable:
                    # TimescaleDB requires the partitioning column in every unique index.
                    conn.execute(
                        text(
                            "ALTER TABLE market_ticks DROP CONSTRAINT market_ticks_pkey, "
                            "ADD PRIMARY KEY (id, ts)"
                        )
                    )
                    conn.execute(
                        text("SELECT create_hypertable('market_ticks', 'ts', migrate_data => TRUE)")
                    )
            _TIMESCALEDB_ACTIVE = True
        except Exception as exc:
            # Plain Postgres without TimescaleDB extension — table still works normally
            logger.warning("TimescaleDB hypertable not enabled: %s", exc)
            _TIMESCALEDB_ACTIVE = False
