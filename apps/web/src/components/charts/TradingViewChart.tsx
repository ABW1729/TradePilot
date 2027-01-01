"use client";

import React, { useEffect, useRef, useState } from "react";
import { createChart, ColorType, IChartApi, ISeriesApi, SeriesMarker, Time } from "lightweight-charts";
import {
  ChevronDown,
  MousePointer2,
  Minus,
  TrendingUp,
  SlidersHorizontal,
  Undo2,
  Trash2,
} from "lucide-react";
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
  interval: controlledInterval,
  onIntervalChange,
  ribbonExtras,
  onHoverOhlcv,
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
  interval?: string;
  onIntervalChange?: (next: string) => void;
  ribbonExtras?: React.ReactNode;
  onHoverOhlcv?: (data: { o: number; h: number; l: number; c: number; v: number } | null) => void;
}) {
  const onHoverOhlcvRef = useRef(onHoverOhlcv);
  onHoverOhlcvRef.current = onHoverOhlcv;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const overlaySeriesRef = useRef<ISeriesApi<"Line">[]>([]);
  const candlesDataRef = useRef<Candle[]>([]);
  const lastCandleRef = useRef<{ time: number; open: number; high: number; low: number; close: number } | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const lastOhlcRenderRef = useRef<number>(0);
  const lastDepthOverlayRef = useRef<number>(0);

  const [internalInterval, setInternalInterval] = useState("15minute");
  const interval = controlledInterval ?? internalInterval;
  const setInterval = onIntervalChange ?? setInternalInterval;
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

  // Interactive drawing tools (persisted per symbol in localStorage)
  type DrawTool = "cursor" | "hline" | "trend" | "fib";
  type ChartDrawing =
    | { id: string; type: "hline"; price: number; color: string; dashed?: boolean; width?: number }
    | {
        id: string;
        type: "trend";
        p1: { time: number; price: number };
        p2: { time: number; price: number };
        color: string;
        dashed?: boolean;
        width?: number;
        extendRight?: boolean;
      }
    | { id: string; type: "fib"; p1: { time: number; price: number }; p2: { time: number; price: number } };
  const [drawTool, setDrawTool] = useState<DrawTool>("cursor");
  const [drawings, setDrawings] = useState<ChartDrawing[]>([]);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [draftAnchor, setDraftAnchor] = useState<{ time: number; price: number } | null>(null);
  const [hoverPoint, setHoverPoint] = useState<{ time: number; price: number; x: number; y: number } | null>(null);
  const drawingsKey = `tradepilot-drawings-${symbol}`;
  const selectedDrawing = drawings.find((d) => d.id === selectedDrawingId) || null;
  const updateSelectedDrawing = (patch: Record<string, any>) => {
    if (!selectedDrawingId) return;
    setDrawings((prev) =>
      prev.map((d) => (d.id === selectedDrawingId ? ({ ...d, ...patch } as ChartDrawing) : d))
    );
  };

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(drawingsKey);
      setDrawings(raw ? JSON.parse(raw) : []);
    } catch {
      setDrawings([]);
    }
    setSelectedDrawingId(null);
    setDraftAnchor(null);
    setHoverPoint(null);
  }, [drawingsKey]);

  useEffect(() => {
    try {
      window.localStorage.setItem(drawingsKey, JSON.stringify(drawings));
    } catch {
      // ignore quota errors
    }
  }, [drawings, drawingsKey]);

  const chartShellRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (chartShellRef.current && target && !chartShellRef.current.contains(target)) {
        setDraftAnchor(null);
        setHoverPoint(null);
        setDrawTool("cursor");
        setSelectedDrawingId(null);
      }
    };
    document.addEventListener("mousedown", onOutsideClick);
    return () => document.removeEventListener("mousedown", onOutsideClick);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDraftAnchor(null);
        setHoverPoint(null);
        setDrawTool("cursor");
        setSelectedDrawingId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const barSeconds = () => (INTERVALS.find((i) => i.id === interval) || INTERVALS[2]).seconds;

  const coordToTimeAny = (x: number): number | null => {
    const chart = chartRef.current;
    if (!chart) return null;
    const ts = chart.timeScale();
    const rawTime = ts.coordinateToTime(x);
    if (rawTime !== null && rawTime !== undefined) return Number(rawTime);
    const bars = candlesDataRef.current;
    if (!bars.length) return null;
    const logical = ts.coordinateToLogical(x);
    if (logical === null) return null;
    const step = barSeconds();
    const lastIdx = bars.length - 1;
    const lNum = Number(logical);
    if (lNum > lastIdx) return Math.round(bars[lastIdx].time + (lNum - lastIdx) * step);
    if (lNum < 0) return Math.round(bars[0].time + lNum * step);
    return bars[Math.max(0, Math.min(lastIdx, Math.round(lNum)))].time;
  };

  const timeToCoordAny = (t: number): number | null => {
    const chart = chartRef.current;
    if (!chart) return null;
    const ts = chart.timeScale();
    const c = ts.timeToCoordinate(t as Time);
    if (c !== null) return Number(c);
    const bars = candlesDataRef.current;
    if (!bars.length) return null;
    const step = barSeconds();
    const lastIdx = bars.length - 1;
    let logical: number;
    if (t > bars[lastIdx].time) {
      logical = lastIdx + (t - bars[lastIdx].time) / step;
    } else if (t < bars[0].time) {
      logical = (t - bars[0].time) / step;
    } else {
      // Binary search nearest bar inside range
      let lo = 0;
      let hi = lastIdx;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (bars[mid].time < t) lo = mid + 1;
        else hi = mid;
      }
      logical = lo;
    }
    const lc = ts.logicalToCoordinate(logical as any);
    return lc !== null ? Number(lc) : null;
  };

  const getChartPoint = (e: React.MouseEvent<HTMLDivElement>) => {
    const chart = chartRef.current;
    const series = candleSeriesRef.current;
    if (!chart || !series) return null;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const psWidth = chart.priceScale("right").width() || 60;
    if (x >= rect.width - psWidth || x < 0 || y < 0 || y > rect.height) return null;
    const price = series.coordinateToPrice(y);
    if (price === null || !Number.isFinite(Number(price))) return null;
    const timeVal = coordToTimeAny(x);
    if (timeVal === null || !Number.isFinite(timeVal)) return null;
    return { x, y, time: timeVal, price: Number(Number(price).toFixed(2)) };
  };

  const handleDrawClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (drawTool === "cursor") return;
    const pt = getChartPoint(e);
    if (!pt) return;
    e.stopPropagation();
    if (drawTool === "hline") {
      setDrawings((prev) => [
        ...prev,
        { id: `d-${Date.now()}`, type: "hline", price: pt.price, color: "#0284c7" },
      ]);
      return;
    }
    if (!draftAnchor) {
      setDraftAnchor({ time: pt.time, price: pt.price });
    } else {
      if (drawTool === "trend") {
        setDrawings((prev) => [
          ...prev,
          {
            id: `d-${Date.now()}`,
            type: "trend",
            p1: draftAnchor,
            p2: { time: pt.time, price: pt.price },
            color: "#7c3aed",
          },
        ]);
      } else if (drawTool === "fib") {
        setDrawings((prev) => [
          ...prev,
          {
            id: `d-${Date.now()}`,
            type: "fib",
            p1: draftAnchor,
            p2: { time: pt.time, price: pt.price },
          },
        ]);
      }
      setDraftAnchor(null);
      setHoverPoint(null);
    }
  };

  const handleDrawMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (drawTool === "cursor" || !draftAnchor) return;
    const pt = getChartPoint(e);
    if (pt) setHoverPoint(pt);
  };

  const [drawingDrag, setDrawingDrag] = useState<{
    id: string;
    handle: "p1" | "p2" | "body";
    startX: number;
    startY: number;
    orig: ChartDrawing;
  } | null>(null);

  const startDrawingDrag = (
    e: React.MouseEvent,
    d: ChartDrawing,
    handle: "p1" | "p2" | "body"
  ) => {
    if (draftAnchor) return;
    e.stopPropagation();
    e.preventDefault();
    setSelectedDrawingId(d.id);
    setDrawingDrag({ id: d.id, handle, startX: e.clientX, startY: e.clientY, orig: d });
  };

  const handleDrawingDragMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!drawingDrag) return;
    const chart = chartRef.current;
    const series = candleSeriesRef.current;
    if (!chart || !series) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const priceRaw = series.coordinateToPrice(y);
    if (priceRaw === null || !Number.isFinite(Number(priceRaw))) return;
    const curPrice = Number(Number(priceRaw).toFixed(2));
    const ts = chart.timeScale();
    const timeRaw = ts.coordinateToTime(x);
    const curTime =
      timeRaw !== null && timeRaw !== undefined ? Number(timeRaw) : null;

    setDrawings((prev) =>
      prev.map((item) => {
        if (item.id !== drawingDrag.id) return item;
        if (item.type === "hline" && drawingDrag.orig.type === "hline") {
          return { ...item, price: curPrice };
        }
        if (item.type === "trend" && drawingDrag.orig.type === "trend") {
          if (drawingDrag.handle === "p1") {
            return {
              ...item,
              p1: { time: curTime ?? item.p1.time, price: curPrice },
            };
          }
          if (drawingDrag.handle === "p2") {
            return {
              ...item,
              p2: { time: curTime ?? item.p2.time, price: curPrice },
            };
          }
          const dx = e.clientX - drawingDrag.startX;
          const dy = e.clientY - drawingDrag.startY;
          const ox1 = ts.timeToCoordinate(drawingDrag.orig.p1.time as Time);
          const ox2 = ts.timeToCoordinate(drawingDrag.orig.p2.time as Time);
          const oy1 = series.priceToCoordinate(drawingDrag.orig.p1.price);
          const oy2 = series.priceToCoordinate(drawingDrag.orig.p2.price);
          if (ox1 === null || ox2 === null || oy1 === null || oy2 === null) return item;
          const nt1 = ts.coordinateToTime(Number(ox1) + dx);
          const nt2 = ts.coordinateToTime(Number(ox2) + dx);
          const np1 = series.coordinateToPrice(Number(oy1) + dy);
          const np2 = series.coordinateToPrice(Number(oy2) + dy);
          return {
            ...item,
            p1: {
              time: nt1 !== null && nt1 !== undefined ? Number(nt1) : item.p1.time,
              price: np1 !== null && Number.isFinite(Number(np1)) ? Number(Number(np1).toFixed(2)) : item.p1.price,
            },
            p2: {
              time: nt2 !== null && nt2 !== undefined ? Number(nt2) : item.p2.time,
              price: np2 !== null && Number.isFinite(Number(np2)) ? Number(Number(np2).toFixed(2)) : item.p2.price,
            },
          };
        }
        return item;
      })
    );
  };

  const endDrawingDrag = () => {
    setDrawingDrag(null);
  };

  useEffect(() => {
    if (!drawingDrag) return;
    const onMove = (ev: MouseEvent) => {
      const chart = chartRef.current;
      const series = candleSeriesRef.current;
      const el = containerRef.current;
      if (!chart || !series || !el) return;
      const rect = el.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      const priceRaw = series.coordinateToPrice(y);
      if (priceRaw === null || !Number.isFinite(Number(priceRaw))) return;
      const curPrice = Number(Number(priceRaw).toFixed(2));
      const curTime = coordToTimeAny(x);

      setDrawings((prev) =>
        prev.map((item) => {
          if (item.id !== drawingDrag.id) return item;
          if (item.type === "hline" && drawingDrag.orig.type === "hline") {
            return { ...item, price: curPrice };
          }
          if (item.type === "trend" && drawingDrag.orig.type === "trend") {
            if (drawingDrag.handle === "p1") {
              return {
                ...item,
                p1: { time: curTime ?? item.p1.time, price: curPrice },
              };
            }
            if (drawingDrag.handle === "p2") {
              return {
                ...item,
                p2: { time: curTime ?? item.p2.time, price: curPrice },
              };
            }
            const dx = ev.clientX - drawingDrag.startX;
            const dy = ev.clientY - drawingDrag.startY;
            const ox1 = timeToCoordAny(drawingDrag.orig.p1.time);
            const ox2 = timeToCoordAny(drawingDrag.orig.p2.time);
            const oy1 = series.priceToCoordinate(drawingDrag.orig.p1.price);
            const oy2 = series.priceToCoordinate(drawingDrag.orig.p2.price);
            if (ox1 === null || ox2 === null || oy1 === null || oy2 === null) return item;
            const nt1 = coordToTimeAny(ox1 + dx);
            const nt2 = coordToTimeAny(ox2 + dx);
            const np1 = series.coordinateToPrice(Number(oy1) + dy);
            const np2 = series.coordinateToPrice(Number(oy2) + dy);
            return {
              ...item,
              p1: {
                time: nt1 ?? item.p1.time,
                price:
                  np1 !== null && Number.isFinite(Number(np1))
                    ? Number(Number(np1).toFixed(2))
                    : item.p1.price,
              },
              p2: {
                time: nt2 ?? item.p2.time,
                price:
                  np2 !== null && Number.isFinite(Number(np2))
                    ? Number(Number(np2).toFixed(2))
                    : item.p2.price,
              },
            };
          }
          return item;
        })
      );
    };
    const onUp = () => setDrawingDrag(null);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [drawingDrag]);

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
      setTpPrice(
        order.target_price !== null && order.target_price !== undefined
          ? Number(order.target_price)
          : null
      );
      setSlPrice(
        order.stop_loss_price !== null && order.stop_loss_price !== undefined
          ? Number(order.stop_loss_price)
          : null
      );
      setCtxMenu(null);
      if (order.averaged) {
        setTradeToast(
          `Averaged ${side}: total ${order.quantity} @ avg ₹${order.entry_price}`
        );
        onNotify?.(
          `Averaged ${side}: total ${order.quantity} ${label || symbol} @ avg ₹${order.entry_price}`,
          side === "BUY" ? "buy" : "sell"
        );
      } else {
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
      onOrderPlaced?.();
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
      onOrderPlaced?.();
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

    const istCrosshairFmt = new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const istDateFmt = new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
    });
    const istTimeFmt = new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });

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
      localization: {
        timeFormatter: (time: Time) => {
          if (typeof time !== "number") return String(time);
          const d = new Date(time * 1000);
          return interval === "1day"
            ? istDateFmt.format(d)
            : `${istCrosshairFmt.format(d)} IST`;
        },
      },
      rightPriceScale: { borderColor, scaleMargins: { top: 0.14, bottom: 0.2 } },
      timeScale: {
        borderColor,
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time: Time, tickMarkType: number) => {
          if (typeof time !== "number") return String(time);
          const d = new Date(time * 1000);
          // tickMarkType: 0=Year, 1=Month, 2=DayOfMonth, 3=Time, 4=TimeWithSeconds
          if (tickMarkType <= 2 || interval === "1day") return istDateFmt.format(d);
          return istTimeFmt.format(d);
        },
      },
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
      if (!param.time) {
        onHoverOhlcvRef.current?.(null);
        return;
      }
      const d = param.seriesData.get(candleSeries) as any;
      const vData = param.seriesData.get(volumeSeries) as any;
      if (d && d.open !== undefined) {
        setOhlc({ o: d.open, h: d.high, l: d.low, c: d.close });
        onHoverOhlcvRef.current?.({
          o: Number(d.open),
          h: Number(d.high),
          l: Number(d.low),
          c: Number(d.close),
          v: Number(vData?.value ?? 0),
        });
      } else {
        onHoverOhlcvRef.current?.(null);
      }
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
    <div ref={chartShellRef} className="space-y-2.5">
      {/* Indicator Ribbon: Indicators + MTF + Live Flow Pills (+ Timeframes when uncontrolled) */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {!controlledInterval &&
            INTERVALS.map((iv) => (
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
          <div className="relative" ref={dropdownRef}>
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

          {ribbonExtras}
        </div>

        {loadingMore && (
          <span className="rounded-md bg-[#EBF6F2] px-2 py-0.5 text-[10px] font-medium text-[#0D7C5D]">
            Loading older...
          </span>
        )}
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
          {/* Compact Drawing Toolbar */}
          <div className="flex items-center gap-0.5 rounded-lg border border-slate-200 bg-slate-50 p-0.5">
            {(
              [
                { id: "cursor", label: "Cursor", icon: MousePointer2 },
                { id: "hline", label: "Horizontal Line", icon: Minus },
                { id: "trend", label: "Trend Line", icon: TrendingUp },
                { id: "fib", label: "Fib Retracement", icon: SlidersHorizontal },
              ] as const
            ).map((tool) => {
              const Icon = tool.icon;
              const active = drawTool === tool.id;
              return (
                <button
                  key={tool.id}
                  type="button"
                  onClick={() => {
                    setDrawTool(tool.id);
                    setDraftAnchor(null);
                    setHoverPoint(null);
                  }}
                  title={tool.label}
                  className={`rounded-md p-1 transition ${
                    active
                      ? "bg-[#0D7C5D] text-white shadow-sm"
                      : "text-slate-600 hover:bg-slate-200/70"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => setDrawings((prev) => prev.slice(0, -1))}
              disabled={drawings.length === 0}
              title="Undo last drawing"
              className="rounded-md p-1 text-slate-600 transition hover:bg-slate-200/70 disabled:opacity-35"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setDrawings([]);
                setDraftAnchor(null);
                setHoverPoint(null);
              }}
              disabled={drawings.length === 0}
              title="Clear all drawings"
              className="rounded-md p-1 text-rose-600 transition hover:bg-rose-50 disabled:opacity-35"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
          {drawTool !== "cursor" && (
            <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700">
              {drawTool === "hline"
                ? "Click chart to place H-Line"
                : !draftAnchor
                ? `Click start point (${drawTool === "fib" ? "Fib" : "Trend"})`
                : `Click end point (Esc cancels)`}
            </span>
          )}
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
        className={`relative overflow-hidden rounded-xl border border-slate-200 bg-white ${
          dragMode ? "cursor-ns-resize" : drawTool !== "cursor" ? "cursor-crosshair" : ""
        }`}
        onContextMenu={handleChartContextMenu}
        onMouseDown={drawTool === "cursor" ? handleChartMouseDown : undefined}
        onMouseMove={drawTool === "cursor" ? handleChartMouseMove : handleDrawMove}
        onMouseUp={drawTool === "cursor" ? handleChartMouseUp : undefined}
        onMouseLeave={drawTool === "cursor" ? handleChartMouseUp : undefined}
        onWheel={scheduleCoordTick}
      >
        {/* Interactive click capture layer when drawing or dragging a drawing */}
        {(drawTool !== "cursor" || drawingDrag !== null) && (
          <div
            className={`absolute inset-0 right-14 z-[15] ${
              drawingDrag ? "cursor-grabbing" : "cursor-crosshair"
            }`}
            onMouseDown={drawingDrag ? undefined : handleDrawClick}
            onMouseMove={drawingDrag ? handleDrawingDragMove : handleDrawMove}
            onMouseUp={endDrawingDrag}
          />
        )}

        {/* Floating TradingView-style Ribbon when a drawing is selected */}
        {selectedDrawing && (
          <div
            className={`absolute left-1/2 top-2.5 z-30 flex -translate-x-1/2 flex-wrap items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] shadow-lg backdrop-blur ${
              darkMode
                ? "border-slate-700 bg-slate-900/95 text-slate-200"
                : "border-slate-200 bg-white/95 text-slate-800"
            }`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <span
              className={`pr-1 text-[10px] font-semibold uppercase tracking-wide ${
                darkMode ? "text-slate-400" : "text-slate-500"
              }`}
            >
              {selectedDrawing.type === "hline"
                ? "H-Line"
                : selectedDrawing.type === "trend"
                ? "Trend"
                : "Fib"}
            </span>
            {selectedDrawing.type !== "fib" && (
              <>
                <div
                  className={`flex items-center gap-1 border-l pl-1.5 ${
                    darkMode ? "border-slate-700" : "border-slate-200"
                  }`}
                >
                  {["#7c3aed", "#0284c7", "#059669", "#d97706", "#e11d48", "#64748b"].map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => updateSelectedDrawing({ color: c })}
                      title={`Color ${c}`}
                      className={`h-4 w-4 rounded-full border transition ${
                        selectedDrawing.color === c
                          ? darkMode
                            ? "scale-110 border-white ring-1 ring-slate-500"
                            : "scale-110 border-slate-900 ring-1 ring-slate-300"
                          : "border-transparent hover:scale-105"
                      }`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
                <div
                  className={`flex items-center gap-0.5 border-l pl-1.5 ${
                    darkMode ? "border-slate-700" : "border-slate-200"
                  }`}
                >
                  {[1, 2, 3].map((w) => {
                    const curW = selectedDrawing.width ?? (selectedDrawing.type === "trend" ? 2 : 1.5);
                    return (
                      <button
                        key={w}
                        type="button"
                        onClick={() => updateSelectedDrawing({ width: w })}
                        title={`Width ${w}px`}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          Math.round(curW) === w
                            ? darkMode
                              ? "bg-slate-100 text-slate-900"
                              : "bg-slate-900 text-white"
                            : darkMode
                            ? "text-slate-300 hover:bg-slate-800"
                            : "text-slate-600 hover:bg-slate-100"
                        }`}
                      >
                        {w}px
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    updateSelectedDrawing({
                      dashed:
                        selectedDrawing.type === "hline"
                          ? !(selectedDrawing.dashed ?? true)
                          : !(selectedDrawing.dashed ?? false),
                    })
                  }
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                    darkMode
                      ? "border-slate-700 text-slate-200 hover:bg-slate-800"
                      : "border-slate-200 text-slate-700 hover:bg-slate-100"
                  }`}
                  title="Toggle solid / dashed"
                >
                  {(selectedDrawing.type === "hline"
                    ? selectedDrawing.dashed ?? true
                    : selectedDrawing.dashed ?? false)
                    ? "Dashed"
                    : "Solid"}
                </button>
              </>
            )}
            {selectedDrawing.type === "trend" && (
              <button
                type="button"
                onClick={() => updateSelectedDrawing({ extendRight: !selectedDrawing.extendRight })}
                className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold transition ${
                  selectedDrawing.extendRight
                    ? darkMode
                      ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-300"
                      : "border-[#0D7C5D] bg-[#EBF6F2] text-[#0D7C5D]"
                    : darkMode
                    ? "border-slate-700 text-slate-200 hover:bg-slate-800"
                    : "border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
                title="Extend trend line along its direction"
              >
                Extend
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setDrawings((prev) => prev.filter((d) => d.id !== selectedDrawing.id));
                setSelectedDrawingId(null);
              }}
              className={`ml-0.5 rounded border p-1 ${
                darkMode
                  ? "border-rose-500/40 bg-rose-500/15 text-rose-400 hover:bg-rose-500/25"
                  : "border-rose-200 bg-rose-50 text-rose-600 hover:bg-rose-100"
              }`}
              title="Delete drawing"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setSelectedDrawingId(null)}
              className={`rounded px-1.5 py-0.5 text-sm font-bold leading-none ${
                darkMode
                  ? "text-slate-400 hover:bg-slate-800 hover:text-white"
                  : "text-slate-500 hover:bg-slate-100 hover:text-slate-900"
              }`}
              title="Close toolbar"
            >
              ×
            </button>
          </div>
        )}

        {/* Saved + In-Progress SVG Drawings Overlay */}
        {(drawings.length > 0 || (draftAnchor && hoverPoint)) && (() => {
          const chart = chartRef.current;
          const series = candleSeriesRef.current;
          if (!chart || !series) return null;
          const ts = chart.timeScale();
          const FIB_LEVELS = [
            { r: 0, label: "0%", color: "#64748b" },
            { r: 0.236, label: "23.6%", color: "#0284c7" },
            { r: 0.382, label: "38.2%", color: "#0d9488" },
            { r: 0.5, label: "50%", color: "#d97706" },
            { r: 0.618, label: "61.8%", color: "#e11d48" },
            { r: 0.786, label: "78.6%", color: "#7c3aed" },
            { r: 1, label: "100%", color: "#64748b" },
          ];
          const timeToX = (t: number) => timeToCoordAny(t);
          const priceToY = (p: number) => {
            const c = series.priceToCoordinate(p);
            return c !== null ? Number(c) : null;
          };
          return (
            <svg
              className="pointer-events-none absolute inset-0 z-[16] h-full w-full"
              style={{ right: "56px" }}
            >
              {drawings.map((d) => {
                const removeDrawing = (e: React.MouseEvent) => {
                  e.stopPropagation();
                  e.preventDefault();
                  setDrawings((prev) => prev.filter((item) => item.id !== d.id));
                  if (selectedDrawingId === d.id) setSelectedDrawingId(null);
                };
                if (d.type === "hline") {
                  const y = priceToY(d.price);
                  if (y === null) return null;
                  const lblText = `H ₹${d.price}`;
                  const badgeW = Math.max(70, lblText.length * 6.5 + 14);
                  const isDashed = d.dashed ?? true;
                  const strokeW = d.width ?? 1.5;
                  return (
                    <g key={d.id}>
                      {!draftAnchor && (
                        <line
                          x1="0"
                          y1={y}
                          x2="100%"
                          y2={y}
                          stroke="transparent"
                          strokeWidth="12"
                          className="pointer-events-auto cursor-ns-resize"
                          onMouseDown={(e) => startDrawingDrag(e, d, "body")}
                        />
                      )}
                      <line
                        x1="0"
                        y1={y}
                        x2="100%"
                        y2={y}
                        stroke={d.color}
                        strokeWidth={selectedDrawingId === d.id ? strokeW + 0.8 : strokeW}
                        strokeDasharray={isDashed ? "5 3" : undefined}
                      />
                      <rect
                        x="6"
                        y={y - 16}
                        width={badgeW}
                        height="15"
                        rx="3"
                        fill={d.color}
                        className={!draftAnchor ? "pointer-events-auto cursor-ns-resize" : ""}
                        onMouseDown={(e) => startDrawingDrag(e, d, "body")}
                      />
                      <text x="10" y={y - 5} fontSize="10" fill="#ffffff" fontWeight="600">
                        {lblText}
                      </text>
                    </g>
                  );
                }
                if (d.type === "trend") {
                  const x1 = timeToX(d.p1.time);
                  const y1 = priceToY(d.p1.price);
                  const x2 = timeToX(d.p2.time);
                  const y2 = priceToY(d.p2.price);
                  if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
                  const mx = (x1 + x2) / 2;
                  const my = (y1 + y2) / 2;
                  const isDashed = d.dashed ?? false;
                  const strokeW = d.width ?? 2;
                  let ex2 = x2;
                  let ey2 = y2;
                  if (d.extendRight && x2 !== x1) {
                    const slope = (y2 - y1) / (x2 - x1);
                    const targetX = x2 >= x1 ? Math.max(x2, 1800) : Math.min(x2, -200);
                    ex2 = targetX;
                    ey2 = y1 + slope * (targetX - x1);
                  }
                  return (
                    <g key={d.id}>
                      {!draftAnchor && (
                        <line
                          x1={x1}
                          y1={y1}
                          x2={ex2}
                          y2={ey2}
                          stroke="transparent"
                          strokeWidth="12"
                          className="pointer-events-auto cursor-grab"
                          onMouseDown={(e) => startDrawingDrag(e, d, "body")}
                        >
                          <title>Click for options · Drag to move trend line</title>
                        </line>
                      )}
                      <line
                        x1={x1}
                        y1={y1}
                        x2={ex2}
                        y2={ey2}
                        stroke={d.color}
                        strokeWidth={selectedDrawingId === d.id ? strokeW + 0.8 : strokeW}
                        strokeDasharray={isDashed ? "5 3" : undefined}
                      />
                      <circle
                        cx={x1}
                        cy={y1}
                        r={10}
                        fill="transparent"
                        className={!draftAnchor ? "pointer-events-auto cursor-move" : ""}
                        onMouseDown={(e) => startDrawingDrag(e, d, "p1")}
                      />
                      <circle
                        cx={x1}
                        cy={y1}
                        r={!draftAnchor ? 5.5 : 3.5}
                        fill={d.color}
                        stroke="#ffffff"
                        strokeWidth="1.5"
                        className="pointer-events-none"
                      >
                        <title>Drag to extend or move start point</title>
                      </circle>
                      <circle
                        cx={x2}
                        cy={y2}
                        r={10}
                        fill="transparent"
                        className={!draftAnchor ? "pointer-events-auto cursor-move" : ""}
                        onMouseDown={(e) => startDrawingDrag(e, d, "p2")}
                      />
                      <circle
                        cx={x2}
                        cy={y2}
                        r={!draftAnchor ? 5.5 : 3.5}
                        fill={d.color}
                        stroke="#ffffff"
                        strokeWidth="1.5"
                        className="pointer-events-none"
                      >
                        <title>Drag to extend or move end point</title>
                      </circle>
                    </g>
                  );
                }
                if (d.type === "fib") {
                  const x1 = timeToX(d.p1.time);
                  const x2 = timeToX(d.p2.time);
                  const leftX = x1 !== null && x2 !== null ? Math.min(x1, x2) : 0;
                  const rightX = x1 !== null && x2 !== null ? Math.max(x1, x2) : 600;
                  const hi = Math.max(d.p1.price, d.p2.price);
                  const lo = Math.min(d.p1.price, d.p2.price);
                  const diff = hi - lo;
                  if (diff <= 0) return null;
                  const topY = priceToY(hi);
                  const lineRight = Math.max(rightX, leftX + 120);
                  return (
                    <g key={d.id}>
                      {FIB_LEVELS.map((lv) => {
                        const lvlP = Number((hi - diff * lv.r).toFixed(2));
                        const y = priceToY(lvlP);
                        if (y === null) return null;
                        return (
                          <g
                            key={lv.label}
                            className={drawTool === "cursor" ? "pointer-events-auto cursor-pointer" : ""}
                            onMouseDown={(e) => {
                              if (drawTool !== "cursor") return;
                              e.stopPropagation();
                              setSelectedDrawingId(d.id);
                            }}
                          >
                            <line
                              x1={leftX}
                              y1={y}
                              x2={lineRight}
                              y2={y}
                              stroke={lv.color}
                              strokeWidth={lv.r === 0.5 || lv.r === 0.618 ? "1.6" : "1"}
                              strokeDasharray={lv.r === 0 || lv.r === 1 ? undefined : "4 3"}
                            />
                            <text
                              x={leftX + 4}
                              y={y - 3}
                              fontSize="9.5"
                              fill={lv.color}
                              fontWeight="700"
                            >
                              {lv.label} (₹{lvlP})
                            </text>
                          </g>
                        );
                      })}
                    </g>
                  );
                }
                return null;
              })}
              {/* Live Preview while placing second point */}
              {draftAnchor && hoverPoint && (() => {
                const x1 = timeToX(draftAnchor.time);
                const y1 = priceToY(draftAnchor.price);
                if (x1 === null || y1 === null) return null;
                if (drawTool === "trend") {
                  return (
                    <line
                      x1={x1}
                      y1={y1}
                      x2={hoverPoint.x}
                      y2={hoverPoint.y}
                      stroke="#7c3aed"
                      strokeWidth="1.5"
                      strokeDasharray="4 3"
                    />
                  );
                }
                if (drawTool === "fib") {
                  const hi = Math.max(draftAnchor.price, hoverPoint.price);
                  const lo = Math.min(draftAnchor.price, hoverPoint.price);
                  const diff = hi - lo;
                  const lx = Math.min(x1, hoverPoint.x);
                  const rx = Math.max(x1, hoverPoint.x, lx + 100);
                  return (
                    <g opacity="0.75">
                      {FIB_LEVELS.map((lv) => {
                        const y = priceToY(hi - diff * lv.r);
                        if (y === null) return null;
                        return (
                          <line
                            key={lv.label}
                            x1={lx}
                            y1={y}
                            x2={rx}
                            y2={y}
                            stroke={lv.color}
                            strokeWidth="1"
                            strokeDasharray="3 3"
                          />
                        );
                      })}
                    </g>
                  );
                }
                return null;
              })()}
            </svg>
          );
        })()}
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
