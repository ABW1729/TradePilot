"""Server-Sent Events (SSE) contract for streaming agent updates."""

from datetime import datetime, timezone
from typing import Any

from pydantic import BaseModel, Field

from .enums import StreamEventType


class StreamEvent(BaseModel):
    event: StreamEventType
    session_id: str
    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    data: dict[str, Any] = Field(default_factory=dict)

    def to_sse(self) -> dict[str, str]:
        return {
            "event": self.event.value,
            "data": self.model_dump_json(),
        }
