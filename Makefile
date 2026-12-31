.PHONY: help install-py install-web dev-api dev-web test eval compose-up compose-down lint

help:
	@echo "TradePilot AI commands:"
	@echo "  install-py    Install Python dependencies in .venv"
	@echo "  install-web   Install Next.js frontend dependencies"
	@echo "  dev-api       Run FastAPI backend on :8000"
	@echo "  dev-web       Run Next.js frontend on :3000"
	@echo "  test          Run pytest unit, contract, and integration tests"
	@echo "  eval          Run golden-set evaluation suite"
	@echo "  compose-up    Start PostgreSQL, Redis, OTEL, Prometheus, Grafana, Langfuse"
	@echo "  compose-down  Stop Docker Compose stack"

install-py:
	python -m pip install -e ".[dev]"

install-web:
	cd apps/web && npm install

dev-api:
	uvicorn api.main:app --reload --host 0.0.0.0 --port 8000

dev-web:
	cd apps/web && npm run dev

test:
	pytest -v

eval:
	python -m evals.runner

compose-up:
	docker compose -f infra/compose/docker-compose.yml up -d

compose-down:
	docker compose -f infra/compose/docker-compose.yml down

lint:
	ruff check .
