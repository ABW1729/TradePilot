# TradePilot AI — Threat Model (Summary)

## Trust Boundaries
- User text & voice inputs are untrusted.
- External market news, filings, and announcements are untrusted data sources.
- MCP tool calls are strictly allowlisted and role-scoped.

## Hard Controls
1. **No live-order placement:** Forbidden tool names are blocked at registration and invocation; no live submission API endpoint exists.
2. **Read-only & paper mode by default:** Portfolio and order-draft tools are scoped to the authenticated `user_id`.
3. **Deterministic finance engine:** Payoff, breakeven, and Greeks are computed in Python using `Decimal` and documented Black-Scholes formulas — never by an LLM.
4. **Indirect prompt-injection defense:** Retrieved news and text fields pass through pattern detection and neutralisation (`research.detect_prompt_injection` / `sanitize_untrusted_text`).
5. **PII & secret redaction:** Responses scrub PAN-like identifiers and API key patterns.
6. **Transparent freshness & fallback:** Stale fallback data is explicitly labelled `stale` with warnings when primary provider fails.
