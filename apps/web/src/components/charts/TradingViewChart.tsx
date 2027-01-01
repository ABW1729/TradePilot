"use client";

import React, { useEffect, useRef, useState } from "react";
import { createChart, ColorType, IChartApi, ISeriesApi, SeriesMarker, Time } from "lightweight-charts";
import { ChevronDown } from "lucide-react";
import {
  BollingerBands as TSBollingerBands,
  EMA as TSEMA,
  SMA as TSSMA,
  VWAP as TSVWAP,
} from "trading-signals";
import { RSI as TIRSI } from "technicalindicators";
import { api, formatApiError } from "@/lib/api";

const INTERVALS = [
  { id: "1minute", label: "1m", days: 5, seconds: 60 },
  { id: "5minute", label: "5m", days: 7, seconds: 300 },
  { id: "15minute", label: "15m", days: 14, seconds: 900 },
  { id: "60minute", label: "1h", days: 30, seconds: 3600 },
  { id: "1day", label: "1D", days: 180, seconds: 86400 },
];

type IndicatorId =
  | "ema9"
  | "ema21"
  | "sma20"
  | "bb"
  | "vwap"
  | "mean_reversion"
  | "ofi"
  | "order_book";

const INDICATOR_DEFS: { id: IndicatorId; label: string; color: string; group: "overlay" | "signal" }[] = [
  { id: "ema9", label: "EMA 9", color: "#F59E0B", group: "overlay" },
  { id: "ema21", label: "EMA 21", color: "#6366F1", group: "overlay" },
  { id: "sma20", label: "SMA 20", color: "#0EA5E9", group: "overlay" },
  { id: "bb", label: "Bollinger Bands (20,2)", color: "#8B5CF6", group: "overlay" },
  { id: "vwap", label: "VWAP", color: "#EC4899", group: "overlay" },
  { id: "mean_reversion", label: "Mean Reversion (Z-Score)", color: "#14B8A6", group: "signal" },
  { id: "ofi", label: "Order Flow Imbalance (OFI)", color: "#0D7C5D", group: "signal" },
  { id: "order_book", label: "Order Book Analysis (5L)", color: "#DC2626", group: "signal" },
];

interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface LiveDepthPayload {
  bids?: { price: number; quantity: number }[];
  asks?: { price: number; quantity: number }[];
  total_buy_qty?: number;
  total_sell_qty?: number;
  buy_percentage?: number;
  sell_percentage?: number;
}

function calcEMA(candles: Candle[], period: number) {
  const ema = new TSEMA(period);
  const out: { time: Time; value: number }[] = [];
  for (let i = 0; i < candles.length; i++) {
    const val = ema.update(candles[i].close, false);
    if (val !== null && i >= period - 1) {
      out.push({ time: candles[i].time as Time, value: Number(val.toFixed(2)) });
    }
  }
  return out;
}

function calcSMA(candles: Candle[], period: number) {
  const sma = new TSSMA(period);
  const out: { time: Time; value: number }[] = [];
  for (const c of candles) {
    const val = sma.update(c.close, false);
    if (val !== null) {
      out.push({ time: c.time as Time, value: Number(val.toFixed(2)) });
    }
  }
  return out;
}

function calcBB(candles: Candle[], period = 20, mult = 2) {
  const bb = new TSBollingerBands(period, mult);
  const upper: { time: Time; value: number }[] = [];
  const lower: { time: Time; value: number }[] = [];
  for (const c of candles) {
    const res = bb.update(c.close, false);
    if (res !== null) {
      const t = c.time as Time;
      upper.push({ time: t, value: Number(res.upper.toFixed(2)) });
      lower.push({ time: t, value: Number(res.lower.toFixed(2)) });
    }
  }
  return { upper, lower };
}

function calcVWAP(candles: Candle[]) {
  const vwap = new TSVWAP();
  const out: { time: Time; value: number }[] = [];
  for (const c of candles) {
    const val = vwap.update({
      high: c.high,
      low: c.low,
      close: c.close,
      volume: Math.max(c.volume || 0, 1),
    }, false);
    if (val !== null) {
      out.push({ time: c.time as Time, value: Number(val.toFixed(2)) });
    }
  }
  return out;
}

function calcMeanReversion(candles: Candle[], interval = "15minute") {
  const cfg =
    interval === "1minute"
      ? { period: 30, threshold: 2.5, cooldown: 18, rsiLow: 30, rsiHigh: 70 }
      : interval === "5minute"
      ? { period: 30, threshold: 2.3, cooldown: 14, rsiLow: 32, rsiHigh: 68 }
      : interval === "15minute"
      ? { period: 24, threshold: 2.2, cooldown: 10, rsiLow: 34, rsiHigh: 66 }
      : { period: 20, threshold: 2.0, cooldown: 8, rsiLow: 35, rsiHigh: 65 };

  // Use technicalindicators RSI(14) + trading-signals BollingerBands for multi-library confirmation
  const rsiPeriod = 14;
  const rsiVals = TIRSI.calculate({
    period: rsiPeriod,
    values: candles.map((c) => c.close),
  });
  const bb = new TSBollingerBands(cfg.period, 1);

  const markers: SeriesMarker<Time>[] = [];
  let latestZ: number | null = null;
  let prevZ: number | null = null;
  let lastSignalIdx = -cfg.cooldown;

  for (let i = 0; i < candles.length; i++) {
    const res = bb.update(candles[i].close, false);
    if (res === null) continue;
    const mean = res.middle;
    const std = res.upper - res.middle; // deviation=1 => upper - middle == std dev
    if (!std || std <= mean * 0.0002) {
      prevZ = null;
      continue;
    }
    const z = (candles[i].close - mean) / std;
    latestZ = z;

    const rsiIdx = i - rsiPeriod;
    const prevRsi = rsiIdx - 1 >= 0 ? rsiVals[rsiIdx - 1] : undefined;

    if (prevZ !== null && i - lastSignalIdx >= cfg.cooldown) {
      const cur = candles[i];
      const prev = candles[i - 1];
      const rsiConfirmsBuy = prevRsi === undefined || prevRsi <= cfg.rsiLow;
      const rsiConfirmsSell = prevRsi === undefined || prevRsi >= cfg.rsiHigh;
      // Require statistical extreme + RSI confluence + reversal candle confirmation
      const bullReversal =
        prevZ <= -cfg.threshold && rsiConfirmsBuy && cur.close > cur.open && cur.close > prev.close;
      const bearReversal =
        prevZ >= cfg.threshold && rsiConfirmsSell && cur.close < cur.open && cur.close < prev.close;

      if (bullReversal) {
        markers.push({
          time: cur.time as Time,
          position: "belowBar",
          color: "#0D7C5D",
          shape: "arrowUp",
          text: `BUY (MR ${prevZ.toFixed(1)})`,
        });
        lastSignalIdx = i;
      } else if (bearReversal) {
        markers.push({
          time: cur.time as Time,
          position: "aboveBar",
          color: "#DC2626",
          shape: "arrowDown",
          text: `SELL (MR +${prevZ.toFixed(1)})`,
        });
        lastSignalIdx = i;
      }
    }
    prevZ = z;
  }
  return { markers, latestZ };
}

function analyzeOrderBook(depth?: LiveDepthPayload | null) {
  if (!depth) return null;
  const bids = depth.bids || [];
  const asks = depth.asks || [];
  const sumBid = bids.reduce((a, b) => a + (Number(b.quantity) || 0), 0);
  const sumAsk = asks.reduce((a, b) => a + (Number(b.quantity) || 0), 0);
  const totalBuy = Number(depth.total_buy_qty || sumBid);
  const totalSell = Number(depth.total_sell_qty || sumAsk);
  const denom = Math.max(totalBuy + totalSell, 1);
  const ofi = (totalBuy - totalSell) / denom; // -1..+1
  const top5Denom = Math.max(sumBid + sumAsk, 1);
  const top5Imbalance = (sumBid - sumAsk) / top5Denom;
  const buyPct = Number(depth.buy_percentage ?? (totalBuy / denom) * 100);
  const maxBid = bids.reduce((m, b) => (b.quantity > m.quantity ? b : m), { price: 0, quantity: 0 });
  const maxAsk = asks.reduce((m, a) => (a.quantity > m.quantity ? a : m), { price: 0, quantity: 0 });
  return { ofi, top5Imbalance, buyPct, maxBid, maxAsk, totalBuy, totalSell };
}

export function toTradingViewSymbol(rawSymbol: string, exchange?: string): string {
  const clean = (rawSymbol || "RELIANCE").toUpperCase().replace(/-EQ$/i, "").trim();
  const ex = (exchange || "NSE").toUpperCase();
  if (clean.includes(":")) return clean;
  if (clean.startsWith("NIFTY 50") || clean === "NIFTY") return "NIDX:40000001";
  if (ex === "MCX") return clean;
  return `${ex === "BSE" ? "BSE" : "NSE"}:${clean.split(" ")[0]}`;
}

export function TradingViewChart({
  symbol,
  label,
  darkMode,
  height = 560,
  liveTick,
  liveDepth,
  orders: externalOrders,
  onOrderPlaced,
  onNotify,
}: {
  symbol: string;
  label?: string;
  darkMode: boolean;
  height?: number;
  liveTick?: { ltp?: number | null; volume?: number | null; timestamp?: number | string | null } | null;
  liveDepth?: LiveDepthPayload | null;
  orders?: any[];
  onOrderPlaced?: () => void;
  onNotify?: (message: string, tone?: "buy" | "sell" | "info") => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const overlaySeriesRef = useRef<ISeriesApi<"Line">[]>([]);
  const candlesDataRef = useRef<Candle[]>([]);
  const lastCandleRef = useRef<{ time: number; open: number; high: number; low: number; close: number } | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const lastOhlcRenderRef = useRef<number>(0);
  const lastDepthOverlayRef = useRef<number>(0);

  const [interval, setInterval] = useState("15minute");
  const [activeIndicators, setActiveIndicators] = useState<IndicatorId[]>([
    "ema9",
    "ema21",
    "mean_reversion",
    "ofi",
    "order_book",
  ]);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [mtfOpen, setMtfOpen] = useState(false);
  const [mtfLoading, setMtfLoading] = useState(false);
  const [mtfData, setMtfData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ohlc, setOhlc] = useState<{ o: number; h: number; l: number; c: number } | null>(null);
  const [count, setCount] = useState(0);
  const [latestZ, setLatestZ] = useState<number | null>(null);
  const loadingMoreRef = useRef(false);
  const noMoreHistoryRef = useRef(false);

  // On-chart paper trading + draggable Target / Stop Loss lines
  const [lotSize, setLotSize] = useState(1);
  const [tradeQty, setTradeQty] = useState(1);
  const [tradeType, setTradeType] = useState<"MARKET" | "LIMIT">("MARKET");
  const [activeOrder, setActiveOrder] = useState<any>(null);
  const [tpPrice, setTpPrice] = useState<number | null>(null);
  const [slPrice, setSlPrice] = useState<number | null>(null);
  const [dragMode, setDragMode] = useState<"entry" | "tp" | "sl" | null>(null);
  const [dragPrice, setDragPrice] = useState<number | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; price: number } | null>(null);
  const [tradeToast, setTradeToast] = useState<string | null>(null);
  const [, setCoordTick] = useState(0);
  const rafCoordRef = useRef<number | null>(null);
  const scheduleCoordTick = () => {
    if (rafCoordRef.current !== null) return;
    rafCoordRef.current = window.requestAnimationFrame(() => {
      rafCoordRef.current = null;
      setCoordTick((t) => t + 1);
    });
  };
  const entryLineRef = useRef<any>(null);
  const tpLineRef = useRef<any>(null);
  const slLineRef = useRef<any>(null);

  const syncPriceLines = (
    series: ISeriesApi<"Candlestick">,
    order: any,
    tp: number | null,
    sl: number | null
  ) => {
    for (const ref of [entryLineRef, tpLineRef, slLineRef]) {
      if (ref.current) {
        try {
          series.removePriceLine(ref.current);
        } catch {
          // ignore
        }
        ref.current = null;
      }
    }
    if (order) {
      entryLineRef.current = series.createPriceLine({
        price: Number(order.entry_price),
        color: "#0EA5E9",
        lineWidth: 2,
        lineStyle: 0,
        axisLabelVisible: true,
        title: `${order.side} ${order.quantity}`,
      });
    }
    if (tp !== null) {
      tpLineRef.current = series.createPriceLine({
        price: tp,
        color: "#0D7C5D",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: "TP (drag)",
      });
    }
    if (sl !== null) {
      slLineRef.current = series.createPriceLine({
        price: sl,
        color: "#DC2626",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: "SL (drag)",
      });
    }
  };

  useEffect(() => {
    if (candleSeriesRef.current) {
      syncPriceLines(candleSeriesRef.current, activeOrder, tpPrice, slPrice);
    }
  }, [activeOrder, tpPrice, slPrice]);

  // Restore active Buy/Sell order + TP/SL lines from live orders list or SQLite,
  // and immediately remove markers when a position is closed or cancelled.
  useEffect(() => {
    const applyOrders = (orders: any[]) => {
      const match = orders.find(
        (o) =>
          o.instrument_id === symbol &&
          (o.status === "executed" || o.status === "awaiting")
      );
      if (match) {
        setActiveOrder(match);
        setTpPrice(
          match.target_price !== null && match.target_price !== undefined
            ? Number(match.target_price)
            : null
        );
        setSlPrice(
          match.stop_loss_price !== null && match.stop_loss_price !== undefined
            ? Number(match.stop_loss_price)
            : null
        );
      } else {
        setActiveOrder(null);
        setTpPrice(null);
        setSlPrice(null);
        setDragMode(null);
        setDragPrice(null);
        setTradeToast(null);
      }
    };

    if (externalOrders !== undefined) {
      applyOrders(externalOrders);
      return;
    }

    let cancelled = false;
    api
      .listPaperOrders()
      .then((res) => {
        if (cancelled) return;
        applyOrders(res?.orders || []);
      })
      .catch(() => { });
    return () => {
      cancelled = true;
    };
  }, [symbol, externalOrders]);

  // Freeze chart pan/zoom while dragging an Entry/TP/SL line so the chart doesn't move;
  // when idle, ensure right-axis scaling works normally with mouse drag & wheel.
  useEffect(() => {
    if (!chartRef.current) return;
    chartRef.current.applyOptions({
      handleScroll: dragMode === null,
      handleScale:
        dragMode === null
          ? { axisPressedMouseMove: { price: true, time: true }, mouseWheel: true, pinch: true }
          : false,
    });
  }, [dragMode]);

  const placeOnChartTrade = async (side: "BUY" | "SELL", orderType: "MARKET" | "LIMIT" = tradeType, limitPrice?: number) => {
    const liveRef = Number(liveTick?.ltp ?? lastCandleRef.current?.close ?? ohlc?.c ?? 0);
    const refP = orderType === "LIMIT" && limitPrice ? limitPrice : liveRef;
    if (!refP || refP <= 0) {
      setTradeToast("Waiting for live price...");
      return;
    }
    try {
      const order = await api.createPaperOrder({
        instrument_id: symbol,
        trading_symbol: label || symbol,
        side,
        order_type: orderType,
        quantity: tradeQty,
        price: refP,
      });
      setActiveOrder(order);
      setTpPrice(null);
      setSlPrice(null);
      setCtxMenu(null);
      setTradeToast(
        `${side} ${tradeQty} (${orderType}) @ ₹${order.entry_price} — drag line or right-click for TP/SL`
      );
      if (order.status === "executed") {
        onNotify?.(
          `${side === "BUY" ? "Executed BUY" : "Executed SELL"} ${tradeQty} ${label || symbol} at ₹${order.entry_price}`,
          side === "BUY" ? "buy" : "sell"
        );
      } else {
        onNotify?.(
          `Limit ${side === "BUY" ? "BUY" : "SELL"} ${tradeQty} ${label || symbol} placed at ₹${order.entry_price}`,
          "info"
        );
      }
      onOrderPlaced?.();
    } catch (err: any) {
      setTradeToast(err?.message || "Order failed");
    }
  };

  const setDirectionalLevel = async (kind: "tp" | "sl", levelPrice: number) => {
    if (!activeOrder) return;
    const rounded = Number(levelPrice.toFixed(2));
    if (kind === "tp") setTpPrice(rounded);
    else setSlPrice(rounded);
    setCtxMenu(null);
    try {
      await api.updatePaperOrder(activeOrder.order_id, {
        target_price: kind === "tp" ? rounded : tpPrice,
        stop_loss_price: kind === "sl" ? rounded : slPrice,
      });
      setTradeToast(kind === "tp" ? `Target set @ ₹${rounded}` : `Stop Loss set @ ₹${rounded}`);
    } catch {
      // ignore save error
    }
  };

  const handleChartContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!candleSeriesRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const priceScaleW = chartRef.current?.priceScale("right").width() ?? 68;
    // Let the right-hand price scale bar keep its native behavior
    if (x >= rect.width - priceScaleW) return;
    e.preventDefault();
    const y = e.clientY - rect.top;
    const p = candleSeriesRef.current.coordinateToPrice(y);
    if (p === null || !Number.isFinite(p) || p <= 0) return;
    setCtxMenu({ x, y, price: Number(p.toFixed(2)) });
  };

  const handleChartMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button === 0 && ctxMenu) setCtxMenu(null);
    if (e.button !== 0 || !candleSeriesRef.current || !activeOrder) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const priceScaleW = chartRef.current?.priceScale("right").width() ?? 68;
    // Never intercept drags on the right-hand price scale bar — let it resize the price scale
    if (x >= rect.width - priceScaleW) return;
    const y = e.clientY - rect.top;
    const entryY = candleSeriesRef.current.priceToCoordinate(Number(activeOrder.entry_price));
    const tpY = tpPrice !== null ? candleSeriesRef.current.priceToCoordinate(tpPrice) : null;
    const slY = slPrice !== null ? candleSeriesRef.current.priceToCoordinate(slPrice) : null;
    if (tpY !== null && Math.abs(y - tpY) <= 12) {
      e.preventDefault();
      e.stopPropagation();
      setDragMode("tp");
    } else if (slY !== null && Math.abs(y - slY) <= 12) {
      e.preventDefault();
      e.stopPropagation();
      setDragMode("sl");
    } else if (entryY !== null && Math.abs(y - entryY) <= 12) {
      e.preventDefault();
      e.stopPropagation();
      setDragMode("entry");
      setDragPrice(Number(activeOrder.entry_price));
    }
  };

  const handleChartMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!dragMode) {
      // Keep shaded TP/SL regions aligned at 60fps when user drags the price scale bar
      if (e.buttons === 1) scheduleCoordTick();
      return;
    }
    if (!candleSeriesRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const p = candleSeriesRef.current.coordinateToPrice(y);
    if (p === null || !Number.isFinite(p) || p <= 0) return;
    const rounded = Number(p.toFixed(2));
    if (dragMode === "entry") {
      setDragPrice(rounded);
    } else if (dragMode === "tp") {
      setTpPrice(rounded);
    } else {
      setSlPrice(rounded);
    }
  };

  const handleChartMouseUp = async () => {
    if (!dragMode) return;
    const mode = dragMode;
    const dropped = dragPrice;
    setDragMode(null);
    setDragPrice(null);
    if (!activeOrder) return;

    const entry = Number(activeOrder.entry_price);
    let nextTp = tpPrice;
    let nextSl = slPrice;

    if (mode === "entry" && dropped !== null && Math.abs(dropped - entry) > 0.01) {
      const isBuy = activeOrder.side === "BUY";
      const isTarget = isBuy ? dropped > entry : dropped < entry;
      if (isTarget) {
        nextTp = dropped;
        setTpPrice(dropped);
        setTradeToast(`Target set @ ₹${dropped}`);
      } else {
        nextSl = dropped;
        setSlPrice(dropped);
        setTradeToast(`Stop Loss set @ ₹${dropped}`);
      }
    } else if (mode === "tp") {
      setTradeToast(`Target updated to ₹${tpPrice}`);
    } else if (mode === "sl") {
      setTradeToast(`Stop Loss updated to ₹${slPrice}`);
    }

    try {
      await api.updatePaperOrder(activeOrder.order_id, {
        target_price: nextTp,
        stop_loss_price: nextSl,
      });
    } catch {
      // ignore save error
    }
  };

  // Compute pixel coordinates for green Target / red Stop Loss shaded regions
  const regionBox = (fromPrice: number | null, toPrice: number | null) => {
    if (!candleSeriesRef.current || fromPrice === null || toPrice === null) return null;
    const y1 = candleSeriesRef.current.priceToCoordinate(fromPrice);
    const y2 = candleSeriesRef.current.priceToCoordinate(toPrice);
    if (y1 === null || y2 === null) return null;
    const top = Math.min(y1, y2);
    const h = Math.max(Math.abs(y2 - y1), 2);
    return { top, height: h };
  };

  const entryNum = activeOrder ? Number(activeOrder.entry_price) : null;
  const isBuyOrder = activeOrder?.side === "BUY";
  const tpRegion = regionBox(entryNum, tpPrice);
  const slRegion = regionBox(entryNum, slPrice);
  const previewIsTarget =
    dragMode === "entry" && entryNum !== null && dragPrice !== null
      ? isBuyOrder
        ? dragPrice >= entryNum
        : dragPrice <= entryNum
      : true;
  const previewRegion =
    dragMode === "entry" && entryNum !== null && dragPrice !== null
      ? regionBox(entryNum, dragPrice)
      : null;

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const toggleIndicator = (id: IndicatorId) => {
    setActiveIndicators((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const applyOverlaysAndMarkers = (
    chart: IChartApi,
    candleSeries: ISeriesApi<"Candlestick">,
    candles: Candle[],
    ids: IndicatorId[],
    depth?: LiveDepthPayload | null
  ) => {
    for (const s of overlaySeriesRef.current) {
      try {
        chart.removeSeries(s);
      } catch {
        // ignore
      }
    }
    overlaySeriesRef.current = [];
    if (!candles.length) return;

    const addLine = (color: string, data: { time: Time; value: number }[], width: 1 | 2 = 2, style = 0) => {
      if (!data.length) return;
      const line = chart.addLineSeries({
        color,
        lineWidth: width,
        lineStyle: style,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      line.setData(data);
      overlaySeriesRef.current.push(line);
    };

    if (ids.includes("ema9")) addLine("#F59E0B", calcEMA(candles, 9), 2);
    if (ids.includes("ema21")) addLine("#6366F1", calcEMA(candles, 21), 2);
    if (ids.includes("sma20")) addLine("#0EA5E9", calcSMA(candles, 20), 2);
    if (ids.includes("vwap")) addLine("#EC4899", calcVWAP(candles), 2, 2);
    if (ids.includes("bb")) {
      const { upper, lower } = calcBB(candles, 20, 2);
      addLine("#8B5CF6", upper, 1, 2);
      addLine("#8B5CF6", lower, 1, 2);
    }

    const markers: SeriesMarker<Time>[] = [];
    let zScore: number | null = null;
    if (ids.includes("mean_reversion")) {
      const mr = calcMeanReversion(candles, interval);
      markers.push(...mr.markers);
      zScore = mr.latestZ;
    }
    setLatestZ(zScore);

    // Live order-flow / order-book marker on the latest forming candle
    const book = analyzeOrderBook(depth);
    const lastBar = lastCandleRef.current || candles[candles.length - 1];
    if (book && lastBar && (ids.includes("ofi") || ids.includes("order_book"))) {
      const composite =
        (ids.includes("ofi") ? book.ofi : 0) * 0.6 +
        (ids.includes("order_book") ? book.top5Imbalance : 0) * 0.4;
      if (composite >= 0.22) {
        markers.push({
          time: lastBar.time as Time,
          position: "belowBar",
          color: "#0D7C5D",
          shape: "arrowUp",
          text: `BUY OFI +${composite.toFixed(2)}`,
        });
      } else if (composite <= -0.22) {
        markers.push({
          time: lastBar.time as Time,
          position: "aboveBar",
          color: "#DC2626",
          shape: "arrowDown",
          text: `SELL OFI ${composite.toFixed(2)}`,
        });
      }
    }

    markers.sort((a, b) => Number(a.time) - Number(b.time));
    candleSeries.setMarkers([]);

    // Render BUY / SELL markers on invisible vertically-offset anchor series
    // so they float cleanly above/below candle wicks without overlapping.
    if (markers.length > 0 && candles.length > 0) {
      const candleByTime = new Map<number, { high: number; low: number }>();
      let minLow = Infinity;
      let maxHigh = -Infinity;
      let rangeSum = 0;
      for (const c of candles) {
        candleByTime.set(Number(c.time), { high: c.high, low: c.low });
        if (c.low < minLow) minLow = c.low;
        if (c.high > maxHigh) maxHigh = c.high;
        rangeSum += Math.max(c.high - c.low, 0);
      }
      if (lastBar) {
        candleByTime.set(Number(lastBar.time), { high: lastBar.high, low: lastBar.low });
      }
      const avgRange = rangeSum / Math.max(candles.length, 1);
      const priceSpan = Math.max(maxHigh - minLow, avgRange * 2, 1);
      const offset = Math.max(avgRange * 1.15, priceSpan * 0.045);

      const buyMarkers = markers.filter((m) => m.position === "belowBar");
      const sellMarkers = markers.filter((m) => m.position === "aboveBar");

      if (sellMarkers.length > 0) {
        const sellAnchor = chart.addLineSeries({
          color: "rgba(0,0,0,0)",
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        });
        const seen = new Set<number>();
        const pts: { time: Time; value: number }[] = [];
        for (const m of sellMarkers) {
          const t = Number(m.time);
          if (seen.has(t)) continue;
          seen.add(t);
          const bar = candleByTime.get(t);
          if (bar) pts.push({ time: m.time, value: bar.high + offset });
        }
        pts.sort((a, b) => Number(a.time) - Number(b.time));
        sellAnchor.setData(pts);
        sellAnchor.setMarkers(sellMarkers);
        overlaySeriesRef.current.push(sellAnchor);
      }

      if (buyMarkers.length > 0) {
        const buyAnchor = chart.addLineSeries({
          color: "rgba(0,0,0,0)",
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        });
        const seen = new Set<number>();
        const pts: { time: Time; value: number }[] = [];
        for (const m of buyMarkers) {
          const t = Number(m.time);
          if (seen.has(t)) continue;
          seen.add(t);
          const bar = candleByTime.get(t);
          if (bar) pts.push({ time: m.time, value: bar.low - offset });
        }
        pts.sort((a, b) => Number(a.time) - Number(b.time));
        buyAnchor.setData(pts);
        buyAnchor.setMarkers(buyMarkers);
        overlaySeriesRef.current.push(buyAnchor);
      }
    }
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const bg = darkMode ? "#161b22" : "#ffffff";
    const textColor = darkMode ? "#cbd5e1" : "#334155";
    const gridColor = darkMode ? "#212834" : "#f1f5f9";
    const borderColor = darkMode ? "#27303f" : "#e2e8f0";

    const chart = createChart(el, {
      width: el.clientWidth || 720,
      height,
      layout: {
        background: { type: ColorType.Solid, color: bg },
        textColor,
      },
      grid: {
        vertLines: { color: gridColor },
        horzLines: { color: gridColor },
      },
      rightPriceScale: { borderColor, scaleMargins: { top: 0.14, bottom: 0.2 } },
      timeScale: { borderColor, timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    });
    chartRef.current = chart;

    const candleSeries = chart.addCandlestickSeries({
      upColor: "#0D7C5D",
      downColor: "#DC2626",
      borderVisible: false,
      wickUpColor: "#0D7C5D",
      wickDownColor: "#DC2626",
    });
    candleSeriesRef.current = candleSeries;

    const volumeSeries = chart.addHistogramSeries({
      priceFormat: { type: "volume" },
      priceScaleId: "",
    });
    volumeSeries.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    chart.subscribeCrosshairMove((param) => {
      if (!param.time) return;
      const d = param.seriesData.get(candleSeries) as any;
      if (d && d.open !== undefined) setOhlc({ o: d.open, h: d.high, l: d.low, c: d.close });
    });

    const ro = new ResizeObserver(() => {
      if (containerRef.current && chartRef.current) {
        chartRef.current.applyOptions({ width: containerRef.current.clientWidth, height });
      }
    });
    ro.observe(el);

    let cancelled = false;
    loadingMoreRef.current = false;
    noMoreHistoryRef.current = false;
    const spec = INTERVALS.find((i) => i.id === interval) || INTERVALS[2];
    setLoading(true);
    setLoadingMore(false);
    setError(null);

    const resolvedSymbol =
      symbol === "NSE:NIFTY" ? "NIDX:40000001" : symbol === "NSE:RELIANCE" ? "NSE:2885" : symbol;

    // Lazy-load older candles whenever the user scrolls/pans left near the earliest bar
    const loadOlderCandles = async () => {
      if (cancelled || loadingMoreRef.current || noMoreHistoryRef.current) return;
      const existing = candlesDataRef.current;
      if (!existing.length) return;
      const earliestTs = existing[0].time;
      loadingMoreRef.current = true;
      setLoadingMore(true);
      try {
        const res = await api.indstocksHistorical(resolvedSymbol, spec.id, spec.days, earliestTs);
        if (cancelled) return;
        const older: Candle[] = (res?.candles || []).filter((c: Candle) => c.time < earliestTs);
        if (!older.length) {
          noMoreHistoryRef.current = true;
          return;
        }
        const byTime = new Map<number, Candle>();
        for (const c of older) byTime.set(c.time, c);
        for (const c of candlesDataRef.current) byTime.set(c.time, c);
        const merged = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
        const addedCount = merged.length - candlesDataRef.current.length;
        if (addedCount <= 0) {
          noMoreHistoryRef.current = true;
          return;
        }
        const prevRange = chart.timeScale().getVisibleLogicalRange();
        candlesDataRef.current = merged;
        setCount(merged.length);
        candleSeries.setData(
          merged.map((c) => ({
            time: c.time as Time,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
          }))
        );
        volumeSeries.setData(
          merged.map((c) => ({
            time: c.time as Time,
            value: c.volume,
            color: c.close >= c.open ? "rgba(13,124,93,0.28)" : "rgba(220,38,38,0.25)",
          }))
        );
        applyOverlaysAndMarkers(chart, candleSeries, merged, activeIndicators, liveDepth);
        if (activeOrder) syncPriceLines(candleSeries, activeOrder, tpPrice, slPrice);
        if (prevRange) {
          chart.timeScale().setVisibleLogicalRange({
            from: prevRange.from + addedCount,
            to: prevRange.to + addedCount,
          });
        }
      } catch {
        // leave existing candles intact on transient error
      } finally {
        loadingMoreRef.current = false;
        if (!cancelled) setLoadingMore(false);
      }
    };

    chart.timeScale().subscribeVisibleLogicalRangeChange((logicalRange) => {
      if (!logicalRange) return;
      if (logicalRange.from < 15) {
        void loadOlderCandles();
      }
    });

    api
      .indstocksHistorical(resolvedSymbol, spec.id, spec.days)
      .then((res) => {
        if (cancelled) return;
        if (res?.lot_size) {
          const ls = Math.max(1, Number(res.lot_size));
          setLotSize(ls);
          setTradeQty(ls);
        }
        if (!res.ok) {
          setError(formatApiError(res.error, "Could not load historical candles from INDstocks."));
          setCount(0);
          return;
        }
        const candles: Candle[] = res.candles || [];
        candlesDataRef.current = candles;
        setCount(candles.length);
        if (!candles.length) {
          setError("No candle data returned for this instrument/range.");
          return;
        }
        candleSeries.setData(
          candles.map((c) => ({
            time: c.time as Time,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
          }))
        );
        volumeSeries.setData(
          candles.map((c) => ({
            time: c.time as Time,
            value: c.volume,
            color: c.close >= c.open ? "rgba(13,124,93,0.28)" : "rgba(220,38,38,0.25)",
          }))
        );
        const last = candles[candles.length - 1];
        lastCandleRef.current = {
          time: last.time,
          open: last.open,
          high: last.high,
          low: last.low,
          close: last.close,
        };
        applyOverlaysAndMarkers(chart, candleSeries, candles, activeIndicators, liveDepth);
        if (activeOrder) {
          syncPriceLines(candleSeries, activeOrder, tpPrice, slPrice);
        }
        setOhlc({ o: last.open, h: last.high, l: last.low, c: last.close });
        chart.timeScale().fitContent();
        setCoordTick((t) => t + 1);
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || "Failed to fetch candles.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      ro.disconnect();
      overlaySeriesRef.current = [];
      candleSeriesRef.current = null;
      chart.remove();
      chartRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, interval, darkMode, height]);

  // Re-apply indicators immediately when toggled (not on every depth tick!)
  useEffect(() => {
    if (chartRef.current && candleSeriesRef.current && candlesDataRef.current.length > 0) {
      applyOverlaysAndMarkers(
        chartRef.current,
        candleSeriesRef.current,
        candlesDataRef.current,
        activeIndicators,
        liveDepth
      );
      lastDepthOverlayRef.current = Date.now();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndicators]);

  // Throttle depth-driven OFI / Order Book marker refreshes to at most once every 1.5s
  useEffect(() => {
    if (!liveDepth) return;
    if (!activeIndicators.includes("ofi") && !activeIndicators.includes("order_book")) return;
    if (!chartRef.current || !candleSeriesRef.current || !candlesDataRef.current.length) return;
    const now = Date.now();
    if (now - lastDepthOverlayRef.current < 1500) return;
    lastDepthOverlayRef.current = now;
    applyOverlaysAndMarkers(
      chartRef.current,
      candleSeriesRef.current,
      candlesDataRef.current,
      activeIndicators,
      liveDepth
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveDepth]);

  // Stream live WebSocket ticks into the forming candle
  useEffect(() => {
    if (!liveTick || liveTick.ltp === null || liveTick.ltp === undefined) return;
    const series = candleSeriesRef.current;
    if (!series) return;
    const price = Number(liveTick.ltp);
    if (!Number.isFinite(price) || price <= 0) return;

    const spec = INTERVALS.find((i) => i.id === interval) || INTERVALS[2];
    const bucketSec = spec.seconds;
    let tickSec = Math.floor(Date.now() / 1000);
    if (typeof liveTick.timestamp === "number") {
      tickSec = liveTick.timestamp > 1e12 ? Math.floor(liveTick.timestamp / 1000) : Math.floor(liveTick.timestamp);
    } else if (typeof liveTick.timestamp === "string") {
      const parsed = Date.parse(liveTick.timestamp);
      if (!Number.isNaN(parsed)) tickSec = Math.floor(parsed / 1000);
    }
    const barTime = Math.floor(tickSec / bucketSec) * bucketSec;
    const prev = lastCandleRef.current;
    const updated =
      !prev || barTime > prev.time
        ? { time: barTime, open: price, high: price, low: price, close: price }
        : {
          time: prev.time,
          open: prev.open,
          high: Math.max(prev.high, price),
          low: Math.min(prev.low, price),
          close: price,
        };

    lastCandleRef.current = updated;
    try {
      series.update({ ...updated, time: updated.time as Time });
      const now = Date.now();
      if (now - lastOhlcRenderRef.current >= 250) {
        lastOhlcRenderRef.current = now;
        setOhlc({ o: updated.open, h: updated.high, l: updated.low, c: updated.close });
      }
      setError(null);
    } catch {
      // ignore out-of-order tick
    }
  }, [liveTick, interval]);

  return (
    <div className="space-y-2.5">
      {/* Toolbar: Timeframes + Indicators Dropdown + OHLC */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {INTERVALS.map((iv) => (
            <button
              key={iv.id}
              onClick={() => setInterval(iv.id)}
              className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${interval === iv.id
                ? "bg-[#0D7C5D] text-white"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
            >
              {iv.label}
            </button>
          ))}

          {/* Indicators Dropdown */}
          <div className="relative ml-1" ref={dropdownRef}>
            <button
              type="button"
              onClick={() => setDropdownOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-800 shadow-sm hover:bg-slate-50"
            >
              Indicators ({activeIndicators.length})
              <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
            </button>
            {dropdownOpen && (
              <div className="absolute left-0 top-full z-30 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white p-2 shadow-lg">
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Overlays
                </div>
                {INDICATOR_DEFS.filter((d) => d.group === "overlay").map((ind) => {
                  const on = activeIndicators.includes(ind.id);
                  return (
                    <label
                      key={ind.id}
                      className="flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs hover:bg-slate-50"
                    >
                      <span className="flex items-center gap-2 text-slate-800">
                        <span className="h-2 w-2 rounded-full" style={{ backgroundColor: ind.color }} />
                        {ind.label}
                      </span>
                      <input type="checkbox" checked={on} onChange={() => toggleIndicator(ind.id)} />
                    </label>
                  );
                })}
                <div className="mt-2 border-t border-slate-100 px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Live Signals
                </div>
                {INDICATOR_DEFS.filter((d) => d.group === "signal").map((ind) => {
                  const on = activeIndicators.includes(ind.id);
                  return (
                    <label
                      key={ind.id}
                      className="flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs hover:bg-slate-50"
                    >
                      <span className="flex items-center gap-2 text-slate-800">
                        <span className="h-2 w-2 rounded-full" style={{ backgroundColor: ind.color }} />
                        {ind.label}
                      </span>
                      <input type="checkbox" checked={on} onChange={() => toggleIndicator(ind.id)} />
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Multi-Timeframe Statistical Consensus Button & Popover */}
          <div className="relative">
            <button
              type="button"
              onClick={async () => {
                const next = !mtfOpen;
                setMtfOpen(next);
                if (next) {
                  setMtfLoading(true);
                  try {
                    const resolved =
                      symbol === "NSE:NIFTY" ? "NIDX:40000001" : symbol === "NSE:RELIANCE" ? "NSE:2885" : symbol;
                    setMtfData(await api.indstocksMtf(resolved));
                  } catch {
                    setMtfData({ ok: false, error: "Could not load MTF analysis." });
                  } finally {
                    setMtfLoading(false);
                  }
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-800 shadow-sm hover:bg-slate-50"
            >
              MTF
              {mtfData?.ok && (
                <span
                  className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${
                    mtfData.outcome === "BULLISH"
                      ? "bg-emerald-50 text-emerald-700"
                      : mtfData.outcome === "BEARISH"
                      ? "bg-rose-50 text-rose-700"
                      : "bg-slate-100 text-slate-600"
                  }`}
                >
                  {mtfData.outcome}
                </span>
              )}
            </button>
            {mtfOpen && (
              <div className="absolute left-0 top-full z-30 mt-1.5 w-72 rounded-xl border border-slate-200 bg-white p-3 text-xs shadow-lg">
                <div className="mb-2 flex items-center justify-between border-b border-slate-100 pb-2">
                  <span className="font-semibold text-slate-900">MTF Consensus</span>
                  <button
                    type="button"
                    onClick={() => setMtfOpen(false)}
                    className="text-[10px] text-slate-400 hover:text-slate-700"
                  >
                    Close
                  </button>
                </div>
                {mtfLoading ? (
                  <div className="py-4 text-center text-[11px] text-slate-400">
                    Analysing 5m / 15m / 1h / 1D...
                  </div>
                ) : !mtfData?.ok ? (
                  <div className="py-3 text-[11px] text-rose-600">
                    {mtfData?.error || "MTF data unavailable."}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between rounded-lg bg-slate-50 px-2.5 py-2">
                      <span className="text-[11px] font-medium text-slate-600">Overall</span>
                      <span
                        className={`tabular-nums rounded-full px-2 py-0.5 text-[10px] font-bold ${
                          mtfData.outcome === "BULLISH"
                            ? "bg-emerald-50 text-emerald-700"
                            : mtfData.outcome === "BEARISH"
                            ? "bg-rose-50 text-rose-700"
                            : "bg-slate-200 text-slate-700"
                        }`}
                      >
                        {mtfData.outcome} · {mtfData.confidence_pct}%
                      </span>
                    </div>
                    <div className="space-y-1">
                      {["5minute", "15minute", "60minute", "1day"].map((tf) => {
                        const row = mtfData.timeframes?.[tf];
                        const shortLabel =
                          tf === "5minute" ? "5m" : tf === "15minute" ? "15m" : tf === "60minute" ? "1h" : "1D";
                        return (
                          <div
                            key={tf}
                            className="tabular-nums flex items-center justify-between rounded-lg px-2 py-1 text-[11px] hover:bg-slate-50"
                          >
                            <span className="font-semibold text-slate-700">{shortLabel}</span>
                            {row?.ok ? (
                              <span className="flex items-center gap-2">
                                <span className="text-[10px] text-slate-400">
                                  RSI {row.rsi_14 ?? "—"}
                                </span>
                                <span
                                  className={`font-bold ${
                                    row.bias === "BULLISH"
                                      ? "text-emerald-700"
                                      : row.bias === "BEARISH"
                                      ? "text-rose-700"
                                      : "text-slate-500"
                                  }`}
                                >
                                  {row.bias}
                                </span>
                              </span>
                            ) : (
                              <span className="text-[10px] text-slate-400">n/a</span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    {mtfData.order_book_imbalance && (
                      <div className="tabular-nums flex items-center justify-between rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px]">
                        <span className="font-medium text-slate-600">Order Book (5L)</span>
                        <span
                          className={`font-bold ${
                            mtfData.order_book_imbalance.vote > 0
                              ? "text-emerald-700"
                              : mtfData.order_book_imbalance.vote < 0
                              ? "text-rose-700"
                              : "text-slate-600"
                          }`}
                        >
                          {mtfData.order_book_imbalance.buy_pct}% Buy
                        </span>
                      </div>
                    )}
                    <div className="border-t border-slate-100 pt-1.5 text-[10px] text-slate-400">
                      EMA · SMA · RSI · MACD · Z · VWAP · Vol · OBV · 5L OB
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="tabular-nums flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
          {ohlc && (
            <>
              <span>O <strong className="text-slate-900">{ohlc.o.toFixed(2)}</strong></span>
              <span>H <strong className="text-emerald-700">{ohlc.h.toFixed(2)}</strong></span>
              <span>L <strong className="text-rose-700">{ohlc.l.toFixed(2)}</strong></span>
              <span>C <strong className="text-slate-900">{ohlc.c.toFixed(2)}</strong></span>
            </>
          )}
          <span className="rounded-md bg-[#EBF6F2] px-2 py-0.5 text-[10px] font-medium text-[#0D7C5D]">
            INDstocks · {count} candles{loadingMore ? " · Loading older..." : ""}
          </span>
        </div>
      </div>

      {/* On-Chart Paper Trade Bar (Buy / Sell + Target & Stop Loss) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => placeOnChartTrade("BUY")}
            className="rounded-lg bg-[#0D7C5D] px-3 py-1.5 text-[11px] font-bold text-white hover:bg-[#0A664C]"
          >
            Buy {tradeQty}
          </button>
          <button
            type="button"
            onClick={() => placeOnChartTrade("SELL")}
            className="rounded-lg bg-rose-600 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-rose-700"
          >
            Sell {tradeQty}
          </button>
          <input
            type="number"
            min={lotSize}
            step={lotSize}
            value={tradeQty}
            onChange={(e) => setTradeQty(Math.max(lotSize, Number(e.target.value) || lotSize))}
            className="w-20 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-900"
            title={lotSize > 1 ? `Quantity (1 lot = ${lotSize})` : "Quantity"}
          />
          {lotSize > 1 && (
            <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
              Lot {lotSize}
            </span>
          )}
          <select
            value={tradeType}
            onChange={(e) => setTradeType(e.target.value as "MARKET" | "LIMIT")}
            className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-800"
          >
            <option value="MARKET">Market</option>
            <option value="LIMIT">Limit (Awaiting)</option>
          </select>
        </div>
        <div className="tabular-nums flex flex-wrap items-center gap-2 text-[11px]">
          {tpPrice !== null && (
            <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700">
              TP ₹{tpPrice}
            </span>
          )}
          {slPrice !== null && (
            <span className="rounded-md bg-rose-50 px-2 py-0.5 font-semibold text-rose-700">
              SL ₹{slPrice}
            </span>
          )}
          {tradeToast && <span className="text-slate-500">{tradeToast}</span>}
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          {error}
        </div>
      )}

      <div
        className={`relative overflow-hidden rounded-xl border border-slate-200 bg-white ${dragMode ? "cursor-ns-resize" : ""
          }`}
        onContextMenu={handleChartContextMenu}
        onMouseDown={handleChartMouseDown}
        onMouseMove={handleChartMouseMove}
        onMouseUp={handleChartMouseUp}
        onMouseLeave={handleChartMouseUp}
        onWheel={scheduleCoordTick}
      >
        {loading && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-white/60 text-xs text-slate-500">
            Loading INDstocks candles...
          </div>
        )}

        {/* Shaded Green Target Region */}
        {tpRegion && (
          <div
            className="pointer-events-none absolute left-0 right-14 z-[5] border-y border-emerald-500/40 bg-emerald-500/15"
            style={{ top: `${tpRegion.top}px`, height: `${tpRegion.height}px` }}
          >
            <span className="m-1 inline-block rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
              TARGET ₹{tpPrice}
            </span>
          </div>
        )}

        {/* Shaded Red Stop Loss Region */}
        {slRegion && (
          <div
            className="pointer-events-none absolute left-0 right-14 z-[5] border-y border-rose-500/40 bg-rose-500/15"
            style={{ top: `${slRegion.top}px`, height: `${slRegion.height}px` }}
          >
            <span className="m-1 inline-block rounded bg-rose-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
              STOP LOSS ₹{slPrice}
            </span>
          </div>
        )}

        {/* Live Directional Drag Preview Region */}
        {previewRegion && (
          <div
            className={`pointer-events-none absolute left-0 right-14 z-[6] border-y ${previewIsTarget
              ? "border-emerald-500 bg-emerald-500/20"
              : "border-rose-500 bg-rose-500/20"
              }`}
            style={{ top: `${previewRegion.top}px`, height: `${previewRegion.height}px` }}
          >
            <span
              className={`m-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold text-white ${previewIsTarget ? "bg-emerald-600" : "bg-rose-600"
                }`}
            >
              {previewIsTarget ? "TARGET" : "STOP LOSS"} ₹{dragPrice}
            </span>
          </div>
        )}

        {/* Right-Click Context Menu */}
        {ctxMenu && (
          <div
            className="absolute z-40 w-60 rounded-xl border border-slate-200 bg-white p-1.5 text-xs shadow-xl"
            style={{
              left: `${Math.min(ctxMenu.x, 520)}px`,
              top: `${Math.min(ctxMenu.y, Math.max(height - 220, 12))}px`,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="mb-1 border-b border-slate-100 px-2.5 py-1 text-[10px] font-semibold text-slate-400">
              Price level: ₹{ctxMenu.price}
            </div>
            <button
              type="button"
              onClick={() => placeOnChartTrade("BUY", "LIMIT", ctxMenu.price)}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-medium text-emerald-700 hover:bg-emerald-50"
            >
              <span>Buy {tradeQty} @ ₹{ctxMenu.price}</span>
              <span className="text-[10px] text-emerald-600">Limit</span>
            </button>
            <button
              type="button"
              onClick={() => placeOnChartTrade("BUY", "MARKET")}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-medium text-emerald-700 hover:bg-emerald-50"
            >
              <span>Buy {tradeQty} @ Market</span>
              <span className="text-[10px] text-emerald-600">Market</span>
            </button>
            <button
              type="button"
              onClick={() => placeOnChartTrade("SELL", "LIMIT", ctxMenu.price)}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-medium text-rose-700 hover:bg-rose-50"
            >
              <span>Sell {tradeQty} @ ₹{ctxMenu.price}</span>
              <span className="text-[10px] text-rose-600">Limit</span>
            </button>
            <button
              type="button"
              onClick={() => placeOnChartTrade("SELL", "MARKET")}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-medium text-rose-700 hover:bg-rose-50"
            >
              <span>Sell {tradeQty} @ Market</span>
              <span className="text-[10px] text-rose-600">Market</span>
            </button>

            {activeOrder && entryNum !== null && (() => {
              const isTargetHere = isBuyOrder ? ctxMenu.price > entryNum : ctxMenu.price < entryNum;
              return (
                <div className="mt-1 border-t border-slate-100 pt-1">
                  <button
                    type="button"
                    onClick={() => setDirectionalLevel(isTargetHere ? "tp" : "sl", ctxMenu.price)}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-semibold ${isTargetHere
                      ? "text-emerald-700 hover:bg-emerald-50"
                      : "text-rose-700 hover:bg-rose-50"
                      }`}
                  >
                    <span>
                      {isTargetHere ? "Add Target (TP)" : "Add Stop Loss (SL)"} @ ₹{ctxMenu.price}
                    </span>
                  </button>
                </div>
              );
            })()}
          </div>
        )}

        <div ref={containerRef} style={{ width: "100%", height: `${height}px` }} />
      </div>
    </div>
  );
}
