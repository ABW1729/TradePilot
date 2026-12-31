"""Research service: news, fundamentals, corporate actions, announcements, and injection defense."""

from .service import ResearchService, detect_prompt_injection, get_research_service, sanitize_untrusted_text

__all__ = ["ResearchService", "detect_prompt_injection", "get_research_service", "sanitize_untrusted_text"]
