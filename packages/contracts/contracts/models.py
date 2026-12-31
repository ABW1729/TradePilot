"""Canonical Pydantic models for TradePilot AI."""

from __future__ import annotations

from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any, Literal

from pydantic import BaseModel, Field

from .enums import (
    AccountMode,
    CardType,
    DataClassification,
    DraftStatus,
    Exchange,
    Freshness,
    InstrumentType,
    OptionType,
    OrderSide,
    OrderType,
    ProductType,
    Segment,
)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class SourceAttribution(BaseModel):
    source: str
    instrument_id: str | None = None
    as_of: datetime
    retrieved_at: datetime = Field(default_factory=utc_now)
    freshness: Freshness = Freshness.UNKNOWN
    classification: DataClassification = DataClassification.RAW_FACT
    note: str | None = None


class Instrument(BaseModel):
    instrument_id: str
    exchange: Exchange = Exchange.NSE
    segment: Segment
    symbol: str
    trading_symbol: str
    name: str
    instrument_type: InstrumentType
    underlying: str | None = None
    expiry: date | None = None
    strike: Decimal | None = None
    option_type: OptionType | None = None
    lot_size: int = 1
    tick_size: Decimal = Decimal("0.05")
    provider_token_map: dict[str, str] = Field(default_factory=dict)
    active_status: bool = True


class QuoteRequest(BaseModel):
    instrument_id: str
    exchange: Literal["NSE"] = "NSE"


class QuoteResponse(BaseModel):
    instrument_id: str
    symbol: str
    trading_symbol: str
    exchange: Exchange = Exchange.NSE
    ltp: Decimal | None = None
    open: Decimal | None = None
    high: Decimal | None = None
    low: Decimal | None = None
    close: Decimal | None = None
    change: Decimal | None = None
    change_pct: Decimal | None = None
    bid: Decimal | None = None
    ask: Decimal | None = None
    volume: int | None = None
    as_of: datetime
    retrieved_at: datetime = Field(default_factory=utc_now)
    source: str
    freshness: Freshness = Freshness.DELAYED
    warnings: list[str] = Field(default_factory=list)
    is_fallback: bool = False


class DepthLevel(BaseModel):
    price: Decimal
    quantity: int
    orders: int = 1


class MarketDepthResponse(BaseModel):
    instrument_id: str
    symbol: str
    exchange: Exchange = Exchange.NSE
    bids: list[DepthLevel] = Field(default_factory=list)
    asks: list[DepthLevel] = Field(default_factory=list)
    total_buy_qty: int = 0
    total_sell_qty: int = 0
    as_of: datetime
    retrieved_at: datetime = Field(default_factory=utc_now)
    source: str
    freshness: Freshness = Freshness.DELAYED
    warnings: list[str] = Field(default_factory=list)
    is_fallback: bool = False


class MarketStatusResponse(BaseModel):
    exchange: Exchange = Exchange.NSE
    segment: Segment = Segment.EQ
    status: Literal["OPEN", "CLOSED", "PRE_OPEN", "POST_CLOSE"]
    session_note: str
    as_of: datetime
    source: str
    freshness: Freshness = Freshness.DELAYED


class OptionGreeks(BaseModel):
    delta: float
    gamma: float
    theta: float
    vega: float
    rho: float | None = None
    iv: float | None = None
    source: Literal["provider", "calculated_black_scholes"] = "calculated_black_scholes"


class OptionChainSide(BaseModel):
    instrument_id: str
    ltp: Decimal | None = None
    bid: Decimal | None = None
    ask: Decimal | None = None
    volume: int | None = None
    oi: int | None = None
    oi_change: int | None = None
    iv: float | None = None
    greeks: OptionGreeks | None = None


class OptionChainStrike(BaseModel):
    strike: Decimal
    ce: OptionChainSide | None = None
    pe: OptionChainSide | None = None


class OptionChainResponse(BaseModel):
    underlying: str
    exchange: Exchange = Exchange.NSE
    expiry: date
    spot_price: Decimal | None = None
    strikes: list[OptionChainStrike] = Field(default_factory=list)
    as_of: datetime
    retrieved_at: datetime = Field(default_factory=utc_now)
    source: str
    freshness: Freshness = Freshness.DELAYED
    warnings: list[str] = Field(default_factory=list)
    is_fallback: bool = False


class FuturesQuote(BaseModel):
    instrument_id: str
    underlying: str
    trading_symbol: str
    expiry: date
    ltp: Decimal
    oi: int
    volume: int
    basis: Decimal
    as_of: datetime
    source: str
    freshness: Freshness = Freshness.DELAYED


class StrategyLeg(BaseModel):
    instrument_id: str
    symbol: str | None = None
    side: OrderSide
    quantity: int = Field(gt=0)
    lot_size: int = Field(default=1, gt=0)
    entry_price: Decimal = Field(ge=0)
    option_type: OptionType | None = None
    strike: Decimal | None = None
    iv: float | None = None


class StrategyRequest(BaseModel):
    name: str
    underlying: str
    exchange: Exchange = Exchange.NSE
    expiry: date
    spot_price: Decimal = Field(gt=0)
    legs: list[StrategyLeg] = Field(min_length=1)
    risk_free_rate: float = 0.068
    days_to_expiry: int = Field(default=7, ge=0)
    price_range_pct: float = 0.08


class StrategyPayoffPoint(BaseModel):
    underlying_price: Decimal
    pnl: Decimal


class StrategyPayoffResult(BaseModel):
    strategy_id: str
    name: str
    underlying: str
    expiry: date
    spot_price: Decimal
    legs: list[StrategyLeg]
    net_premium: Decimal
    net_debit_credit: Literal["DEBIT", "CREDIT", "ZERO"]
    max_profit: Decimal | None
    max_profit_unlimited: bool = False
    max_loss: Decimal | None
    max_loss_unlimited: bool = False
    breakevens: list[Decimal]
    payoff_curve: list[StrategyPayoffPoint]
    scenario_table: list[StrategyPayoffPoint]
    greeks: OptionGreeks | None = None
    estimated_margin: Decimal | None = None
    margin_note: str = "Estimated heuristically (not broker-sourced); confirm with broker before trading."
    assumptions: dict[str, Any] = Field(default_factory=dict)
    classification: DataClassification = DataClassification.DETERMINISTIC_CALC
    as_of: datetime = Field(default_factory=utc_now)


class StrategyComparison(BaseModel):
    strategies: list[StrategyPayoffResult]
    summary: str
    scenario_prices: list[Decimal]
    assumptions: dict[str, Any] = Field(default_factory=dict)


class PortfolioPosition(BaseModel):
    instrument_id: str
    symbol: str
    trading_symbol: str
    exchange: Exchange = Exchange.NSE
    segment: Segment
    product: ProductType
    quantity: int
    average_price: Decimal
    ltp: Decimal
    unrealized_pnl: Decimal
    realized_pnl: Decimal = Decimal("0")
    market_value: Decimal
    greeks: OptionGreeks | None = None


class PortfolioHolding(BaseModel):
    instrument_id: str
    symbol: str
    exchange: Exchange = Exchange.NSE
    quantity: int
    average_price: Decimal
    ltp: Decimal
    current_value: Decimal
    pnl: Decimal
    pnl_pct: Decimal


class PortfolioExposure(BaseModel):
    gross_exposure: Decimal
    net_exposure: Decimal
    long_exposure: Decimal
    short_exposure: Decimal
    by_segment: dict[str, Decimal]
    by_underlying: dict[str, Decimal]
    net_greeks: OptionGreeks | None = None


class PortfolioSummary(BaseModel):
    user_id: str
    account_mode: AccountMode
    total_equity_value: Decimal
    total_unrealized_pnl: Decimal
    total_realized_pnl: Decimal
    available_margin: Decimal
    used_margin: Decimal
    position_count: int
    holding_count: int
    positions: list[PortfolioPosition]
    holdings: list[PortfolioHolding]
    exposure: PortfolioExposure
    as_of: datetime = Field(default_factory=utc_now)
    source: str
    freshness: Freshness = Freshness.DELAYED


class OrderDraftCreateRequest(BaseModel):
    instrument_id: str
    side: OrderSide
    quantity: int = Field(gt=0)
    order_type: OrderType = OrderType.LIMIT
    price: Decimal | None = None
    trigger_price: Decimal | None = None
    product: ProductType = ProductType.CNC
    account_mode: AccountMode = AccountMode.PAPER
    idempotency_key: str | None = None


class OrderDraftValidationIssue(BaseModel):
    code: str
    severity: Literal["error", "warning", "info"]
    field: str | None = None
    message: str


class OrderDraftValidationResult(BaseModel):
    draft_id: str
    is_valid: bool
    status: DraftStatus
    issues: list[OrderDraftValidationIssue] = Field(default_factory=list)
    estimated_notional: Decimal | None = None
    estimated_margin: Decimal | None = None
    margin_note: str = "Estimated heuristically; not broker-sourced."
    checked_at: datetime = Field(default_factory=utc_now)


class OrderDraft(BaseModel):
    draft_id: str
    user_id: str
    account_mode: AccountMode = AccountMode.PAPER
    instrument_id: str
    trading_symbol: str
    exchange: Exchange = Exchange.NSE
    segment: Segment
    side: OrderSide
    quantity: int
    lot_size: int = 1
    order_type: OrderType
    price: Decimal | None = None
    trigger_price: Decimal | None = None
    product: ProductType
    status: DraftStatus = DraftStatus.CREATED
    idempotency_key: str | None = None
    validation: OrderDraftValidationResult | None = None
    created_at: datetime = Field(default_factory=utc_now)
    updated_at: datetime = Field(default_factory=utc_now)


class NewsItem(BaseModel):
    source_id: str
    symbol: str | None = None
    title: str
    summary: str
    publisher: str
    url: str | None = None
    published_at: datetime
    retrieved_at: datetime = Field(default_factory=utc_now)
    injection_flagged: bool = False
    warnings: list[str] = Field(default_factory=list)


class ResearchSummary(BaseModel):
    query: str
    symbol: str | None = None
    summary: str
    facts: list[str] = Field(default_factory=list)
    sources: list[NewsItem] = Field(default_factory=list)
    fundamentals: dict[str, Any] = Field(default_factory=dict)
    corporate_actions: list[dict[str, Any]] = Field(default_factory=list)
    announcements: list[dict[str, Any]] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    as_of: datetime = Field(default_factory=utc_now)


class StructuredCard(BaseModel):
    type: CardType
    schema_version: str = "1.0"
    title: str | None = None
    data: dict[str, Any]
    as_of: datetime = Field(default_factory=utc_now)
    source: str
    freshness: Freshness = Freshness.UNKNOWN
    classification: DataClassification = DataClassification.RAW_FACT
    warnings: list[str] = Field(default_factory=list)


class TraderPreferences(BaseModel):
    user_id: str
    preferred_language: str = "en-IN"
    preferred_response_detail: Literal["concise", "standard", "detailed"] = "standard"
    preferred_instruments: list[str] = Field(default_factory=lambda: ["NIFTY", "RELIANCE", "TCS"])
    preferred_watchlists: list[str] = Field(default_factory=lambda: ["Default NSE"])
    preferred_chart_interval: str = "5m"
    preferred_display_units: Literal["INR", "points"] = "INR"
    voice_enabled: bool = True
    saved_workflows: list[str] = Field(
        default_factory=lambda: [
            "NIFTY nearest option chain",
            "Compare bull call vs bull put spread",
            "Summarise my paper portfolio",
        ]
    )
    updated_at: datetime = Field(default_factory=utc_now)


class TraderPreferencesUpdate(BaseModel):
    preferred_language: str | None = None
    preferred_response_detail: Literal["concise", "standard", "detailed"] | None = None
    preferred_instruments: list[str] | None = None
    preferred_watchlists: list[str] | None = None
    preferred_chart_interval: str | None = None
    preferred_display_units: Literal["INR", "points"] | None = None
    voice_enabled: bool | None = None
    saved_workflows: list[str] | None = None


class AgentChatRequest(BaseModel):
    session_id: str | None = None
    message: str = Field(min_length=1, max_length=4000)
    account_mode: AccountMode = AccountMode.PAPER
    response_mode: Literal["structured", "text"] = "structured"
    channel: Literal["web", "voice"] = "web"


class AgentChatResponse(BaseModel):
    session_id: str
    trace_id: str
    intent: str
    message: str
    cards: list[dict[str, Any]] = Field(default_factory=list)
    sources: list[SourceAttribution] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    tool_calls: list[dict[str, Any]] = Field(default_factory=list)
    confirmation_required: bool = False
    account_mode: AccountMode = AccountMode.PAPER
    latency_ms: float = 0.0


class VoiceQueryRequest(BaseModel):
    session_id: str | None = None
    transcript: str = Field(min_length=1, max_length=2000)
    confidence: float = Field(default=0.95, ge=0.0, le=1.0)
    account_mode: AccountMode = AccountMode.PAPER
    interrupted_previous: bool = False


class VoiceQueryResponse(BaseModel):
    session_id: str
    trace_id: str
    spoken_text: str
    display_text: str
    cards: list[dict[str, Any]] = Field(default_factory=list)
    sources: list[SourceAttribution] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    needs_entity_confirmation: bool = False
    confirmation_prompt: str | None = None
