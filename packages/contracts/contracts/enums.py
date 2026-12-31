"""Canonical enumerations shared across TradePilot AI services."""

from enum import Enum


class Exchange(str, Enum):
    NSE = "NSE"


class Segment(str, Enum):
    EQ = "EQ"
    FO = "FO"
    IDX = "IDX"


class InstrumentType(str, Enum):
    EQUITY = "EQUITY"
    INDEX = "INDEX"
    FUTURE = "FUTURE"
    OPTION = "OPTION"


class OptionType(str, Enum):
    CE = "CE"
    PE = "PE"


class Freshness(str, Enum):
    LIVE = "live"
    DELAYED = "delayed"
    STALE = "stale"
    UNKNOWN = "unknown"


class AccountMode(str, Enum):
    PAPER = "paper"
    READ_ONLY = "read_only"


class UserRole(str, Enum):
    TRADER = "trader"
    ANALYST = "analyst"
    ADMIN = "admin"


class OrderSide(str, Enum):
    BUY = "BUY"
    SELL = "SELL"


class OrderType(str, Enum):
    LIMIT = "LIMIT"
    MARKET = "MARKET"
    SL = "SL"
    SL_M = "SL_M"


class ProductType(str, Enum):
    CNC = "CNC"
    MIS = "MIS"
    NRML = "NRML"


class DraftStatus(str, Enum):
    CREATED = "created"
    VALIDATING = "validating"
    VALIDATED = "validated"
    REJECTED = "rejected"
    AWAITING_TRADER_REVIEW = "awaiting_trader_review"
    EDITED = "edited"
    EXPIRED = "expired"
    CANCELLED = "cancelled"


class DataClassification(str, Enum):
    RAW_FACT = "raw_fact"
    DETERMINISTIC_CALC = "deterministic_calc"
    ESTIMATED = "estimated"
    MODEL_GENERATED = "model_generated"


class CardType(str, Enum):
    QUOTE = "quote_card"
    MARKET_DEPTH = "market_depth_card"
    OPTION_CHAIN = "option_chain_card"
    STRATEGY = "strategy_card"
    STRATEGY_COMPARISON = "strategy_comparison_card"
    PORTFOLIO_SUMMARY = "portfolio_summary_card"
    POSITION_TABLE = "position_table_card"
    ORDER_DRAFT = "order_draft_card"
    RESEARCH_SUMMARY = "research_summary_card"
    ERROR = "error_card"


class StreamEventType(str, Enum):
    AGENT_STATUS = "agent.status"
    AGENT_PLAN_SUMMARY = "agent.plan_summary"
    TOOL_STARTED = "tool.started"
    TOOL_COMPLETED = "tool.completed"
    TOOL_FAILED = "tool.failed"
    RESPONSE_TEXT_DELTA = "response.text.delta"
    RESPONSE_CARD = "response.card"
    RESPONSE_SOURCE = "response.source"
    RESPONSE_COMPLETED = "response.completed"
