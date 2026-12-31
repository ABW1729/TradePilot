"""Order-draft lifecycle, state machine, validation checklist, and audit trail.

Safety boundary: TradePilot AI is strictly read-only and draft-only.
There is NO live order submission method in this service.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from decimal import ROUND_HALF_UP, Decimal
from functools import lru_cache

from contracts import (
    AccountMode,
    DraftStatus,
    Freshness,
    OrderDraft,
    OrderDraftCreateRequest,
    OrderDraftValidationIssue,
    OrderDraftValidationResult,
    OrderSide,
    OrderType,
    ProductType,
    Segment,
)
from instrument_master import get_default_instrument_master
from market_data import MarketDataService, get_market_data_service

MAX_SINGLE_DRAFT_NOTIONAL = Decimal("2500000.00")  # ₹25 lakh safety cap for paper drafts
TWO_DP = Decimal("0.01")


def _q2(val: Decimal) -> Decimal:
    return val.quantize(TWO_DP, rounding=ROUND_HALF_UP)


class OrderDraftService:
    def __init__(self, market_data: MarketDataService | None = None) -> None:
        self.market_data = market_data or get_market_data_service()
        self.master = get_default_instrument_master()
        self._drafts: dict[str, OrderDraft] = {}
        self._idempotency_index: dict[str, str] = {}
        self.audit_log: list[dict] = []

    def _audit(self, user_id: str, action: str, draft_id: str, details: dict | None = None) -> None:
        self.audit_log.append(
            {
                "event_id": f"aud-{uuid.uuid4().hex[:8]}",
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "user_id": user_id,
                "action": action,
                "draft_id": draft_id,
                "details": details or {},
            }
        )

    def create_draft(self, user_id: str, req: OrderDraftCreateRequest) -> OrderDraft:
        if req.idempotency_key:
            key = f"{user_id}:{req.idempotency_key}"
            existing_id = self._idempotency_index.get(key)
            if existing_id and existing_id in self._drafts:
                return self._drafts[existing_id]

        inst = self.master.get(req.instrument_id) or self.master.get_primary_by_symbol(req.instrument_id)
        if inst is None:
            raise LookupError(f"Instrument '{req.instrument_id}' not found in instrument master.")

        draft_id = f"drf-{uuid.uuid4().hex[:10]}"
        now = datetime.now(timezone.utc)
        draft = OrderDraft(
            draft_id=draft_id,
            user_id=user_id,
            account_mode=req.account_mode,
            instrument_id=inst.instrument_id,
            trading_symbol=inst.trading_symbol,
            exchange=inst.exchange,
            segment=inst.segment,
            side=req.side,
            quantity=req.quantity,
            lot_size=inst.lot_size,
            order_type=req.order_type,
            price=req.price,
            trigger_price=req.trigger_price,
            product=req.product,
            status=DraftStatus.CREATED,
            idempotency_key=req.idempotency_key,
            created_at=now,
            updated_at=now,
        )
        self._drafts[draft_id] = draft
        if req.idempotency_key:
            self._idempotency_index[f"{user_id}:{req.idempotency_key}"] = draft_id

        self._audit(
            user_id,
            "order_draft.created",
            draft_id,
            {
                "instrument_id": draft.instrument_id,
                "side": draft.side.value,
                "quantity": draft.quantity,
                "order_type": draft.order_type.value,
                "price": str(draft.price) if draft.price is not None else None,
            },
        )
        # Immediately validate so every returned draft surfaces warnings & status
        self.validate_draft(user_id, draft_id)
        return self._drafts[draft_id]

    def validate_draft(self, user_id: str, draft_id: str) -> OrderDraftValidationResult:
        draft = self._drafts.get(draft_id)
        if draft is None or draft.user_id != user_id:
            raise LookupError(f"Order draft '{draft_id}' not found for user.")

        draft.status = DraftStatus.VALIDATING
        issues: list[OrderDraftValidationIssue] = []
        inst = self.master.get(draft.instrument_id)

        if inst is None or not inst.active_status:
            issues.append(
                OrderDraftValidationIssue(
                    code="INACTIVE_INSTRUMENT",
                    severity="error",
                    field="instrument_id",
                    message="Instrument is missing or inactive.",
                )
            )
        else:
            # Lot-size check
            if draft.quantity % inst.lot_size != 0:
                issues.append(
                    OrderDraftValidationIssue(
                        code="INVALID_LOT_SIZE",
                        severity="error",
                        field="quantity",
                        message=f"Quantity {draft.quantity} must be a multiple of lot size {inst.lot_size}.",
                    )
                )

            # Segment / product compatibility
            if draft.segment == Segment.FO and draft.product == ProductType.CNC:
                issues.append(
                    OrderDraftValidationIssue(
                        code="INVALID_PRODUCT_FOR_SEGMENT",
                        severity="error",
                        field="product",
                        message="CNC product is not valid for F&O contracts. Use NRML or MIS.",
                    )
                )

            # Price / order type checks
            if draft.order_type == OrderType.LIMIT and (draft.price is None or draft.price <= 0):
                issues.append(
                    OrderDraftValidationIssue(
                        code="MISSING_LIMIT_PRICE",
                        severity="error",
                        field="price",
                        message="LIMIT orders require a positive limit price.",
                    )
                )

            if draft.order_type in (OrderType.SL, OrderType.SL_M) and (
                draft.trigger_price is None or draft.trigger_price <= 0
            ):
                issues.append(
                    OrderDraftValidationIssue(
                        code="MISSING_TRIGGER_PRICE",
                        severity="error",
                        field="trigger_price",
                        message=f"{draft.order_type.value} orders require a positive trigger price.",
                    )
                )

            # Tick-size check
            if draft.price is not None and draft.price > 0 and inst.tick_size > 0:
                remainder = draft.price % inst.tick_size
                if remainder != 0:
                    issues.append(
                        OrderDraftValidationIssue(
                            code="INVALID_TICK_SIZE",
                            severity="error",
                            field="price",
                            message=f"Price ₹{draft.price} must be a multiple of tick size ₹{inst.tick_size}.",
                        )
                    )

        # Market freshness & reference price check
        ref_price = draft.price
        try:
            q = self.market_data.get_quote(draft.instrument_id)
            if ref_price is None:
                ref_price = q.ltp
            if q.freshness == Freshness.STALE:
                issues.append(
                    OrderDraftValidationIssue(
                        code="STALE_MARKET_DATA",
                        severity="warning",
                        field="price",
                        message=f"Reference quote from {q.source} is STALE; verify price before submitting externally.",
                    )
                )
            elif q.freshness == Freshness.DELAYED:
                issues.append(
                    OrderDraftValidationIssue(
                        code="DELAYED_MARKET_DATA",
                        severity="info",
                        field="price",
                        message="Validated against simulated/delayed NSE quote.",
                    )
                )
            if draft.price is not None and q.ltp is not None and q.ltp > 0:
                deviation = abs(draft.price - q.ltp) / q.ltp
                if deviation > Decimal("0.05"):
                    issues.append(
                        OrderDraftValidationIssue(
                            code="PRICE_DEVIATION_WARNING",
                            severity="warning",
                            field="price",
                            message=f"Limit price ₹{draft.price} differs from reference LTP ₹{q.ltp} by {deviation * 100:.1f}%.",
                        )
                    )
        except Exception:
            issues.append(
                OrderDraftValidationIssue(
                    code="REFERENCE_PRICE_UNAVAILABLE",
                    severity="warning",
                    field="price",
                    message="Could not fetch reference quote for price deviation check.",
                )
            )

        # Notional & heuristic margin check
        est_notional = None
        est_margin = None
        if ref_price is not None and ref_price > 0:
            est_notional = _q2(ref_price * Decimal(draft.quantity))
            if est_notional > MAX_SINGLE_DRAFT_NOTIONAL:
                issues.append(
                    OrderDraftValidationIssue(
                        code="NOTIONAL_LIMIT_EXCEEDED",
                        severity="error",
                        field="quantity",
                        message=f"Estimated notional ₹{est_notional} exceeds single-draft limit ₹{MAX_SINGLE_DRAFT_NOTIONAL}.",
                    )
                )
            if draft.product == ProductType.CNC and draft.side == OrderSide.BUY:
                est_margin = est_notional
            elif draft.segment == Segment.FO:
                est_margin = _q2(est_notional * Decimal("0.18"))
            else:
                est_margin = _q2(est_notional * Decimal("0.20"))

        if draft.account_mode == AccountMode.PAPER:
            issues.append(
                OrderDraftValidationIssue(
                    code="PAPER_DRAFT_ONLY",
                    severity="info",
                    message="Draft-only mode: TradePilot AI will NOT place a live order. Review and submit via your approved broker flow.",
                )
            )

        has_error = any(i.severity == "error" for i in issues)
        new_status = DraftStatus.REJECTED if has_error else DraftStatus.AWAITING_TRADER_REVIEW
        result = OrderDraftValidationResult(
            draft_id=draft_id,
            is_valid=not has_error,
            status=new_status,
            issues=issues,
            estimated_notional=est_notional,
            estimated_margin=est_margin,
        )
        draft.validation = result
        draft.status = new_status
        draft.updated_at = datetime.now(timezone.utc)

        self._audit(
            user_id,
            "order_draft.validated",
            draft_id,
            {"is_valid": result.is_valid, "status": new_status.value, "issue_count": len(issues)},
        )
        return result

    def get_draft(self, user_id: str, draft_id: str) -> OrderDraft:
        draft = self._drafts.get(draft_id)
        if draft is None or draft.user_id != user_id:
            raise LookupError(f"Order draft '{draft_id}' not found for user.")
        return draft

    def list_drafts(self, user_id: str) -> list[OrderDraft]:
        return sorted(
            [d for d in self._drafts.values() if d.user_id == user_id],
            key=lambda d: d.created_at,
            reverse=True,
        )

    def cancel_draft(self, user_id: str, draft_id: str) -> OrderDraft:
        draft = self.get_draft(user_id, draft_id)
        draft.status = DraftStatus.CANCELLED
        draft.updated_at = datetime.now(timezone.utc)
        self._audit(user_id, "order_draft.cancelled", draft_id)
        return draft


@lru_cache(maxsize=1)
def get_order_draft_service() -> OrderDraftService:
    return OrderDraftService()
