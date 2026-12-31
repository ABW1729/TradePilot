"""Voice channel orchestration (same permissions and safety policies as text chat)."""

from __future__ import annotations

import re
from functools import lru_cache

from contracts import VoiceQueryRequest

_ORDER_WORDS = re.compile(r"\b(buy|sell|draft|order|shares|lots|quantity)\b", re.IGNORECASE)


class VoiceService:
    """Validates speech transcript confidence and prepares concise spoken output."""

    def needs_confirmation(self, req: VoiceQueryRequest) -> tuple[bool, str | None]:
        is_order_like = bool(_ORDER_WORDS.search(req.transcript))
        if req.confidence < 0.78:
            return (
                True,
                f"Speech recognition confidence is low ({req.confidence:.0%}). Please confirm: \"{req.transcript}\"",
            )
        if is_order_like and req.confidence < 0.90:
            return (
                True,
                f"Please confirm the order-draft details before I proceed: \"{req.transcript}\"",
            )
        return False, None

    def to_spoken_text(self, display_text: str, max_chars: int = 380) -> str:
        # Strip markdown symbols for cleaner TTS playback
        cleaned = re.sub(r"[*_`#>|]", "", display_text)
        cleaned = re.sub(r"\s+", " ", cleaned).strip()
        if len(cleaned) <= max_chars:
            return cleaned
        return cleaned[:max_chars].rsplit(" ", 1)[0] + ". Full details are shown on screen."


@lru_cache(maxsize=1)
def get_voice_service() -> VoiceService:
    return VoiceService()
