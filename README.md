# TradePilot AI — NSE Brokerage AI Assistant

A **read-only and draft-only** AI-native assistant for Indian NSE equities and F&O, implementing the full architecture from `tradepilot_ai_nse_job_aligned_architecture.md`.

## Safety Boundary
- **No live order submission:** Neither the MCP tool registry nor the FastAPI gateway exposes a live order placement endpoint.
- **Paper mode by default:** All portfolios and order drafts operate in paper/draft-only mode.
- **Deterministic calculations:** Option payoffs, breakevens, max profit/loss, and theoretical Black-Scholes Greeks are calculated deterministically in `services/finance-engine` using `Decimal`.
- **Transparent provenance:** Every quote, depth, and option-chain response includes `source`, `as_of`, `freshness` (`live` | `delayed` | `stale` | `unknown`), and fallback warnings.

## Structure
- `packages/contracts` — Shared Pydantic contracts, structured UI cards, SSE events, error codes
- `packages/instrument-master` — Versioned canonical NSE instrument master (equities, indices, futures, options)
- `services/finance-engine` — Deterministic multi-leg payoff, breakeven, scenario, and Black-Scholes Greeks engine
- `services/market-data` — Provider router, circuit breaker, TTL cache, simulated primary/secondary replay providers
- `services/portfolio` — User-scoped paper portfolio, holdings, exposure, and net Greek aggregation
- `services/order-drafts` — Draft lifecycle, validation checklist (lot size, tick size, product, notional cap), audit log
- `services/research` — Attributed news, fundamentals, corporate actions, and prompt-injection neutralisation
- `services/voice` — Voice confidence checking and entity confirmation
- `services/mcp-server` — Typed MCP tool registry (allowlisted, role-scoped) + optional FastMCP server wrapper
- `services/agent` — Bounded 10-node LangGraph orchestration workflow with tracing and safety checks
- `services/api` — FastAPI gateway with SSE streaming, SQLAlchemy persistence, and Prometheus `/metrics`
- `apps/web` — Next.js trading workspace (Copilot, Market, Option Chain, Strategies, Portfolio, Order Drafts, Preferences, Operations)
- `evals` — Golden-set evaluation dataset & reproducible runner (`python -m evals.runner`)
- `infra` — Docker Compose (PostgreSQL, Redis, Prometheus, Grafana, API, Web) and Dockerfiles
- `tests` — Unit, contract, and integration test suite (`pytest -v`)

## Quick Start (Local, Zero External Infra)

### 1. Backend API
```powershell
cd tradepilot-ai
python -m pip install -e ".[dev]"
uvicorn api.main:app --reload --port 8000
```

### 2. Frontend Workspace
```powershell
cd tradepilot-ai/apps/web
npm install
npm run dev
```
Open http://localhost:3000.

### 3. Tests & Evaluations
```powershell
cd tradepilot-ai
pytest -v
python -m evals.runner
```
