"""Market data integration layer: adapters, router, circuit breaker, cache, and freshness."""

from .service import MarketDataService, get_market_data_service

__all__ = ["MarketDataService", "get_market_data_service"]
