"""Multi-timeframe statistical indicator consensus engine.

Evaluates 8 candle-based indicators across 5m, 15m, 1h, and 1D real INDstocks candles:
- Trend / Structure: EMA(9/21), SMA(20/50)
- Momentum / Mean Reversion: RSI(14), MACD(12,26,9), Bollinger Z-score(20)
- Volume / Flow: VWAP, Volume Spike (vs 20-bar avg), OBV trend (vs 10-bar avg)
Plus live 5-level Order Book Imbalance (from INDstocksWSHub) for non-index symbols.
"""

from __future__ import annotations

import math
import time
from typing import Any

from market_data.indstocks import get_indstocks_store, get_indstocks_ws_hub

_TIMEFRAMES: list[tuple[str, int, float]] = [
    ("5minute", 7, 0.15),
    ("15minute", 14, 0.20),
    ("60minute", 30, 0.30),
    ("1day", 180, 0.35),
]


def _ema_series(vals: list[float], n: int) -> list[float]:
    if len(vals) < n:
        return []
    k = 2.0 / (n + 1.0)
    out = [sum(vals[:n]) / n]
    for v in vals[n:]:
        out.append(v * k + out[-1] * (1.0 - k))
    return out


def _rsi(vals: list[float], period: int = 14) -> float | None:
    if len(vals) < period + 1:
        return None
    gains = [max(vals[i] - vals[i - 1], 0.0) for i in range(1, len(vals))]
    losses = [max(vals[i - 1] - vals[i], 0.0) for i in range(1, len(vals))]
    avg_g = sum(gains[:period]) / period
    avg_l = sum(losses[:period]) / period
    for i in range(period, len(gains)):
        avg_g = (avg_g * (period - 1) + gains[i]) / period
        avg_l = (avg_l * (period - 1) + losses[i]) / period
    if avg_l == 0:
        return 100.0 if avg_g > 0 else 50.0
    return round(100.0 - (100.0 / (1.0 + avg_g / avg_l)), 2)


def _live_order_book_vote(ws_token: str) -> dict[str, Any] | None:
    """Compute live 5-level Order Book Imbalance from the singleton WS depth cache."""
    if ws_token.upper().startswith(("NIDX:", "BIDX:")):
        return None
    bare = ws_token.split(":", 1)[1] if ":" in ws_token else ws_token
    snap = get_indstocks_ws_hub()._last_depth.get(bare)
    if not snap:
        return None
    data = (snap.get("payload") or {}).get("data") or {}
    bids = data.get("bids") or []
    asks = data.get("asks") or []
    bid_qty = sum(float(b.get("quantity") or 0) for b in bids[:5])
    ask_qty = sum(float(a.get("quantity") or 0) for a in asks[:5])
    total = bid_qty + ask_qty
    if total <= 0:
        return None
    imbalance = (bid_qty - ask_qty) / total  # -1..+1
    vote = 1 if imbalance >= 0.2 else -1 if imbalance <= -0.2 else 0
    return {
        "imbalance": round(imbalance, 3),
        "buy_pct": round((bid_qty / total) * 100.0, 1),
        "vote": vote,
    }


def _score_timeframe(candles: list[dict[str, Any]]) -> dict[str, Any] | None:
    if len(candles) < 5:
        return None
    closes = [float(c["close"]) for c in candles]
    opens = [float(c["open"]) for c in candles]
    highs = [float(c["high"]) for c in candles]
    lows = [float(c["low"]) for c in candles]
    vols = [max(float(c.get("volume") or 0.0), 0.0) for c in candles]
    last = closes[-1]
    has_volume = sum(vols[-min(len(vols), 20):]) > 0

    votes: dict[str, int] = {}

    # 1. EMA 9 / 21 trend (or close vs EMA 9 on newer contracts)
    e9 = _ema_series(closes, 9)
    e21 = _ema_series(closes, 21)
    if e9 and e21:
        votes["ema_9_21"] = 1 if e9[-1] > e21[-1] else -1 if e9[-1] < e21[-1] else 0
    elif e9:
        votes["price_vs_ema9"] = 1 if last > e9[-1] else -1 if last < e9[-1] else 0

    # 2. SMA 20 / 50 structure (or close vs SMA on newer contracts)
    sma_win = min(len(closes), 20)
    sma20 = sum(closes[-sma_win:]) / sma_win
    sma50 = sum(closes[-50:]) / 50.0 if len(closes) >= 50 else None
    if sma50 is not None:
        votes["sma_20_50"] = 1 if sma20 > sma50 else -1 if sma20 < sma50 else 0
    else:
        votes["price_vs_sma20"] = 1 if last > sma20 else -1 if last < sma20 else 0

    # 3. RSI(14) momentum / mean-reversion
    rsi14 = _rsi(closes, 14)
    if rsi14 is not None:
        if rsi14 <= 32:
            votes["rsi_14"] = 1
        elif rsi14 >= 68:
            votes["rsi_14"] = -1
        elif rsi14 > 52:
            votes["rsi_14"] = 1
        elif rsi14 < 48:
            votes["rsi_14"] = -1
        else:
            votes["rsi_14"] = 0

    # 4. MACD(12, 26, 9) histogram sign
    e12 = _ema_series(closes, 12)
    e26 = _ema_series(closes, 26)
    macd_hist: float | None = None
    if e12 and e26:
        offset = len(e12) - len(e26)
        macd_line = [e12[i + offset] - e26[i] for i in range(len(e26))]
        sig = _ema_series(macd_line, 9)
        if sig:
            macd_hist = round(macd_line[-1] - sig[-1], 4)
            votes["macd_12_26_9"] = 1 if macd_hist > 0 else -1 if macd_hist < 0 else 0

    # 5. Z-score(20) mean reversion (when enough bars)
    z20 = 0.0
    if len(closes) >= 10:
        var20 = sum((x - sma20) ** 2 for x in closes[-sma_win:]) / sma_win
        std20 = math.sqrt(var20)
        z20 = round((last - sma20) / std20, 2) if std20 > 0 else 0.0
        if z20 <= -2.0:
            votes["zscore_20"] = 1
        elif z20 >= 2.0:
            votes["zscore_20"] = -1
        else:
            votes["zscore_20"] = 0

    # 6. VWAP (only when candles carry volume)
    vwap_val: float | None = None
    vol_ratio: float | None = None
    obv_trend: str | None = None
    if has_volume:
        cum_pv = sum(((highs[i] + lows[i] + closes[i]) / 3.0) * vols[i] for i in range(len(candles)))
        cum_v = sum(vols)
        if cum_v > 0:
            vwap_val = round(cum_pv / cum_v, 2)
            votes["vwap"] = 1 if last > vwap_val else -1 if last < vwap_val else 0

        # 7. Volume spike (> 1.5x 20-bar average, directional with candle body)
        avg_vol = sum(vols[-21:-1]) / 20.0 if len(vols) >= 21 else sum(vols) / max(len(vols), 1)
        if avg_vol > 0:
            vol_ratio = round(vols[-1] / avg_vol, 2)
            if vol_ratio >= 1.5:
                votes["volume_spike"] = 1 if closes[-1] > opens[-1] else -1 if closes[-1] < opens[-1] else 0
            else:
                votes["volume_spike"] = 0

        # 8. OBV (On-Balance Volume) slope vs 10-bar mean
        obv = [0.0]
        for i in range(1, len(closes)):
            if closes[i] > closes[i - 1]:
                obv.append(obv[-1] + vols[i])
            elif closes[i] < closes[i - 1]:
                obv.append(obv[-1] - vols[i])
            else:
                obv.append(obv[-1])
        if len(obv) >= 10:
            obv_sma10 = sum(obv[-10:]) / 10.0
            if obv[-1] > obv_sma10:
                votes["obv"] = 1
                obv_trend = "UP"
            elif obv[-1] < obv_sma10:
                votes["obv"] = -1
                obv_trend = "DOWN"
            else:
                votes["obv"] = 0
                obv_trend = "FLAT"

    score = sum(votes.values()) / max(len(votes), 1)
    bias = "BULLISH" if score >= 0.2 else "BEARISH" if score <= -0.2 else "NEUTRAL"
    return {
        "candles": len(candles),
        "close": round(last, 2),
        "rsi_14": rsi14,
        "macd_hist": macd_hist,
        "zscore_20": z20,
        "vwap": vwap_val,
        "vol_ratio": vol_ratio,
        "obv_trend": obv_trend,
        "votes": votes,
        "score": round(score, 3),
        "bias": bias,
    }


def _resample_ohlcv(candles: list[dict[str, Any]], bucket_sec: int) -> list[dict[str, Any]]:
    """Deterministically aggregate smaller OHLCV candles into larger timeframe buckets."""
    buckets: dict[int, dict[str, Any]] = {}
    for c in candles:
        ts = int(c["time"])
        bt = (ts // bucket_sec) * bucket_sec
        o = float(c["open"])
        h = float(c["high"])
        l = float(c["low"])
        cl = float(c["close"])
        v = max(float(c.get("volume") or 0.0), 0.0)
        if bt not in buckets:
            buckets[bt] = {"time": bt, "open": o, "high": h, "low": l, "close": cl, "volume": v}
        else:
            b = buckets[bt]
            b["high"] = max(b["high"], h)
            b["low"] = min(b["low"], l)
            b["close"] = cl
            b["volume"] += v
    return [buckets[k] for k in sorted(buckets.keys())]


def compute_mtf_analysis(symbol: str) -> dict[str, Any]:
    store = get_indstocks_store()
    ws_token = store.resolve_ws_token(symbol)
    per_tf: dict[str, Any] = {}
    weighted_sum = 0.0
    weight_total = 0.0
    agree_bull = 0
    agree_bear = 0

    # 2-call hybrid: fetch 5m once (resampled locally into 15m & 60m) + 1D once
    hist_5m = store.get_historical_candles(ws_token, interval="5minute", days=7)
    if not hist_5m.get("ok") and "429" in str(hist_5m.get("error") or ""):
        time.sleep(0.8)
        hist_5m = store.get_historical_candles(ws_token, interval="5minute", days=7)
    candles_5m = hist_5m.get("candles") or []

    if not hist_5m.get("cache_hit"):
        time.sleep(0.35)
    hist_1d = store.get_historical_candles(ws_token, interval="1day", days=180)
    if not hist_1d.get("ok") and "429" in str(hist_1d.get("error") or ""):
        time.sleep(0.8)
        hist_1d = store.get_historical_candles(ws_token, interval="1day", days=180)
    candles_1d = hist_1d.get("candles") or []

    tf_sources: dict[str, tuple[list[dict[str, Any]], float, str, str | None]] = {
        "5minute": (candles_5m, 0.15, "direct", hist_5m.get("error")),
        "15minute": (_resample_ohlcv(candles_5m, 900), 0.20, "resampled_from_5m", hist_5m.get("error")),
        "60minute": (_resample_ohlcv(candles_5m, 3600), 0.30, "resampled_from_5m", hist_5m.get("error")),
        "1day": (candles_1d, 0.35, "direct", hist_1d.get("error")),
    }

    for interval, (candles, weight, mode, err) in tf_sources.items():
        scored = _score_timeframe(candles)
        if scored is None:
            per_tf[interval] = {"ok": False, "weight": weight, "data_mode": mode, "error": err or "Insufficient candles"}
            continue
        scored["ok"] = True
        scored["weight"] = weight
        scored["data_mode"] = mode
        per_tf[interval] = scored
        weighted_sum += scored["score"] * weight
        weight_total += weight
        if scored["bias"] == "BULLISH":
            agree_bull += 1
        elif scored["bias"] == "BEARISH":
            agree_bear += 1

    # Incorporate live 5-level Order Book Imbalance when available (stocks/F&O/MCX)
    ob = _live_order_book_vote(ws_token)
    if ob is not None:
        ob_weight = 0.15
        weighted_sum += float(ob["vote"]) * ob_weight
        weight_total += ob_weight

    if weight_total == 0:
        return {"ok": False, "symbol": symbol, "ws_token": ws_token, "error": "Insufficient historical data."}

    composite = round(weighted_sum / weight_total, 3)
    outcome = "BULLISH" if composite >= 0.2 else "BEARISH" if composite <= -0.2 else "NEUTRAL"
    tf_count = agree_bull + agree_bear + sum(1 for v in per_tf.values() if v.get("ok") and v.get("bias") == "NEUTRAL")
    confidence = round(min(100.0, abs(composite) * 100.0), 1)

    return {
        "ok": True,
        "symbol": symbol.upper(),
        "ws_token": ws_token,
        "outcome": outcome,
        "composite_score": composite,
        "confidence_pct": confidence,
        "timeframes_evaluated": tf_count,
        "bullish_tfs": agree_bull,
        "bearish_tfs": agree_bear,
        "order_book_imbalance": ob,
        "timeframes": per_tf,
        "note": "Statistical consensus using EMA9/21, SMA20/50, RSI14, MACD, Z-score20, VWAP, Volume Spike, OBV, and live 5L Order Book Imbalance (informational only).",
    }
