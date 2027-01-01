"use client";

import React, { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Activity,
  BarChart3,
  Briefcase,
  CandlestickChart,
  ChevronDown,
  ChevronUp,
  FileText,
  Flame,
  Layers,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  Moon,
  Plus,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  TrendingUp,
  X,
} from "lucide-react";
import { api, API_BASE, getAuthToken, setAuthToken, StructuredCard, TraderPreferences } from "@/lib/api";
import {
  getLiveTick,
  publishDepths,
  publishTicks,
  useLiveDepth,
  useLiveTick,
  useLiveTickVersion,
} from "@/lib/liveMarketStore";
import { AuthModal } from "@/components/auth/AuthModal";
import { DataFreshness, formatINR } from "@/components/common/Badges";

const TradingViewChart = dynamic(
  () => import("@/components/charts/TradingViewChart").then((m) => m.TradingViewChart),
  { ssr: false, loading: () => <div className="p-8 text-center text-xs text-slate-400">Loading chart...</div> }
);
const StrategyBuilder = dynamic(
  () => import("@/components/strategies/StrategyBuilder").then((m) => m.StrategyBuilder),
  { ssr: false, loading: () => <div className="p-8 text-center text-xs text-slate-400">Loading strategy builder...</div> }
);
const OrdersPanel = dynamic(
  () => import("@/components/orders/OrdersPanel").then((m) => m.OrdersPanel),
  { ssr: false, loading: () => <div className="p-8 text-center text-xs text-slate-400">Loading orders...</div> }
);
import {
  MarketDepthBody,
  OptionChainBody,
  OrderDraftBody,
  PortfolioSummaryBody,
  QuoteCardBody,
  StrategyComparisonBody,
  StructuredCardRenderer,
} from "@/components/cards/StructuredCards";

type Tab =
  | "copilot"
  | "market"
  | "charts"
  | "options"
  | "commodities"
  | "strategy"
  | "orders"
  | "portfolio"
  | "drafts"
  | "preferences"
  | "ops";

interface WatchlistItem {
  ws_token: string;
  trading_symbol: string;
  exchange: string;
  name?: string;
}

interface ChartTab {
  id: string;
  label: string;
  tvSymbol: string;
  height: number;
  wide: boolean;
}

interface ChatMsg {
  role: "user" | "assistant";
  content: string;
  cards?: StructuredCard[];
  warnings?: string[];
  toolCalls?: { tool: string; ok: boolean; latency_ms: number }[];
  traceId?: string;
}

function formatIsoTimestamps(text: string): string {
  return text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return (
      d.toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }) + " IST"
    );
  });
}

function renderInlineFormatted(text: string): React.ReactNode {
  const formatted = formatIsoTimestamps(text);
  return (
    <div className="space-y-1.5 text-[13px] leading-snug">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => <h1 className="pt-1 text-[15px] font-bold text-slate-900">{children}</h1>,
          h2: ({ children }) => <h2 className="pt-1 text-sm font-bold text-slate-900">{children}</h2>,
          h3: ({ children }) => <h3 className="pt-0.5 text-[13.5px] font-bold text-slate-900">{children}</h3>,
          h4: ({ children }) => <h4 className="pt-0.5 text-[13px] font-semibold text-slate-900">{children}</h4>,
          h5: ({ children }) => <h5 className="text-xs font-semibold text-slate-800">{children}</h5>,
          h6: ({ children }) => <h6 className="text-xs font-semibold text-slate-700">{children}</h6>,
          p: ({ children }) => <p className="leading-snug">{children}</p>,
          ul: ({ children }) => <ul className="list-disc space-y-0.5 pl-4 marker:text-[#0D7C5D]">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal space-y-0.5 pl-4 marker:text-[#0D7C5D]">{children}</ol>,
          li: ({ children }) => <li className="leading-snug">{children}</li>,
          strong: ({ children }) => <strong className="font-semibold text-slate-900">{children}</strong>,
          em: ({ children }) => <em className="italic text-slate-600">{children}</em>,
          code: ({ children, className }) => {
            const isBlock = Boolean(className?.includes("language-"));
            return isBlock ? (
              <code className="block overflow-x-auto rounded-lg bg-slate-900 p-2.5 font-mono text-[11px] text-slate-100">
                {children}
              </code>
            ) : (
              <code className="rounded bg-slate-100 px-1 py-0.5 text-[12px] text-[#0D7C5D]">
                {children}
              </code>
            );
          },
          pre: ({ children }) => <pre className="my-1">{children}</pre>,
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-[#0D7C5D] pl-2.5 italic text-slate-600">
              {children}
            </blockquote>
          ),
          table: ({ children }) => (
            <div className="my-1.5 overflow-x-auto rounded-lg border border-slate-200">
              <table className="tabular-nums w-full border-collapse text-left text-xs">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-slate-50 text-slate-700">{children}</thead>,
          th: ({ children }) => <th className="border-b border-slate-200 px-2 py-1 font-semibold">{children}</th>,
          td: ({ children }) => <td className="border-b border-slate-100 px-2 py-1">{children}</td>,
          hr: () => <hr className="my-1.5 border-slate-200" />,
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="font-medium text-[#0D7C5D] underline decoration-[#0D7C5D]/40 hover:decoration-[#0D7C5D]"
            >
              {children}
            </a>
          ),
        }}
      >
        {formatted}
      </ReactMarkdown>
    </div>
  );
}

const STARTER_CARDS = [
  {
    title: "Market Pulse",
    subtitle: "Check NIFTY or stock prices with source & freshness",
    prompt: "How is NIFTY trading right now?",
    icon: TrendingUp,
  },
  {
    title: "Option Chain",
    subtitle: "Explore nearest expiry CE/PE strikes, OI & IV",
    prompt: "Show me the nearest NIFTY option chain",
    icon: Layers,
  },
  {
    title: "Strategy Compare",
    subtitle: "Compare bull call vs bull put spreads deterministically",
    prompt: "Compare a bull call spread and a bull put spread on NIFTY",
    icon: BarChart3,
  },
  {
    title: "Prepare a Draft",
    subtitle: "Validate a limit order draft safely before placing",
    prompt: "Prepare a limit order draft for 25 shares of RELIANCE at ₹1280",
    icon: FileText,
  },
];

function LiveLtpCell({ wsToken }: { wsToken: string }) {
  const tick = useLiveTick(wsToken);
  return (
    <>
      {tick?.ltp !== undefined && tick?.ltp !== null
        ? `₹${Number(tick.ltp).toLocaleString("en-IN")}`
        : "—"}
    </>
  );
}

function LivePositionsCard({
  chartOrders,
  openChartTab,
  refreshChartOrders,
  showToast,
}: {
  chartOrders: any[];
  openChartTab: (label: string, wsToken: string) => void;
  refreshChartOrders: () => Promise<void>;
  showToast: (message: string, tone?: "buy" | "sell" | "info") => void;
}) {
  useLiveTickVersion();
  const openOrders = chartOrders.filter(
    (o) => o.status === "executed" || o.status === "awaiting"
  );
  const computeLivePnl = (o: any) => {
    const oTick = getLiveTick(String(o.instrument_id || ""));
    const liveLtp =
      oTick?.ltp !== undefined && oTick?.ltp !== null
        ? Number(oTick.ltp)
        : Number(o.ltp ?? o.entry_price ?? 0);
    const entry = Number(o.entry_price ?? 0);
    const qty = Number(o.quantity ?? 0);
    const sign = o.side === "BUY" ? 1 : -1;
    const pnl = o.status === "executed" ? (liveLtp - entry) * qty * sign : 0;
    return { liveLtp, pnl };
  };
  const totalOpenPnl = openOrders.reduce(
    (sum, o) => sum + computeLivePnl(o).pnl,
    0
  );
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-slate-900">Positions</span>
          <span className="rounded-full bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700">
            {openOrders.length}
          </span>
        </div>
        <span
          className={`tabular-nums text-[11px] font-bold ${
            totalOpenPnl >= 0 ? "text-emerald-700" : "text-rose-700"
          }`}
          title="Total unrealized P&L"
        >
          P&amp;L {totalOpenPnl >= 0 ? "+" : ""}
          {formatINR(totalOpenPnl)}
        </span>
      </div>
      {openOrders.length === 0 ? (
        <div className="py-5 text-center text-[11px] text-slate-400">
          No open positions. Right-click the chart to place a paper order.
        </div>
      ) : (
        <div className="max-h-72 space-y-2 overflow-y-auto pr-0.5">
          {openOrders.map((o) => {
            const { liveLtp, pnl } = computeLivePnl(o);
            const hasSl = o.stop_loss_price !== null && o.stop_loss_price !== undefined;
            const hasTp = o.target_price !== null && o.target_price !== undefined;
            return (
              <div
                key={o.order_id}
                className="rounded-lg border border-slate-200 bg-white p-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => openChartTab(o.trading_symbol, o.instrument_id)}
                    className="truncate text-left text-[11px] font-semibold text-slate-900 hover:text-[#0D7C5D]"
                    title={`Open ${o.trading_symbol} chart`}
                  >
                    {o.trading_symbol}
                  </button>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                      o.side === "BUY"
                        ? "bg-emerald-50 text-emerald-700"
                        : "bg-rose-50 text-rose-700"
                    }`}
                  >
                    {o.side} · {o.quantity}
                  </span>
                </div>
                <div className="tabular-nums mt-1.5 flex items-center justify-between text-[10px] text-slate-500">
                  <span>Entry {formatINR(o.entry_price)}</span>
                  <span>LTP {formatINR(liveLtp)}</span>
                </div>
                <div className="tabular-nums mt-1 flex items-center justify-between text-[10px] text-slate-500">
                  <span>
                    SL:{" "}
                    <span className={hasSl ? "font-semibold text-rose-600" : "text-slate-400"}>
                      {hasSl ? formatINR(o.stop_loss_price) : "—"}
                    </span>
                  </span>
                  <span>
                    Target:{" "}
                    <span className={hasTp ? "font-semibold text-emerald-600" : "text-slate-400"}>
                      {hasTp ? formatINR(o.target_price) : "—"}
                    </span>
                  </span>
                </div>
                <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-100 pt-1.5">
                  <div className="flex items-baseline gap-1">
                    {o.status !== "awaiting" && (
                      <span className="text-[9px] font-medium uppercase tracking-wide text-slate-400">
                        P&amp;L
                      </span>
                    )}
                    <span
                      className={`tabular-nums text-[11px] font-bold ${
                        o.status === "awaiting"
                          ? "text-amber-700"
                          : pnl >= 0
                          ? "text-emerald-700"
                          : "text-rose-700"
                      }`}
                    >
                      {o.status === "awaiting"
                        ? "Awaiting limit"
                        : `${pnl >= 0 ? "+" : ""}${formatINR(pnl)}`}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      const wasExecuted = o.status === "executed";
                      const res = await api.cancelPaperOrder(o.order_id);
                      if (wasExecuted) {
                        const exitP = res?.exit_price ?? liveLtp;
                        showToast(`Sold ${o.quantity} ${o.trading_symbol} at ₹${exitP}`, "sell");
                      } else {
                        showToast("Order cancelled", "info");
                      }
                      await refreshChartOrders();
                    }}
                    className="rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-700 hover:bg-rose-100"
                  >
                    {o.status === "executed" ? "Sell" : "Cancel"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function LiveChartCard({
  ct,
  darkMode,
  wsConnected,
  chartOrders,
  openChartTab,
  refreshChartOrders,
  showToast,
  onSubscribeToken,
}: {
  ct: ChartTab;
  darkMode: boolean;
  wsConnected: boolean;
  chartOrders: any[];
  openChartTab: (label: string, wsToken: string) => void;
  refreshChartOrders: () => Promise<void>;
  showToast: (message: string, tone?: "buy" | "sell" | "info") => void;
  onSubscribeToken?: (wsToken: string) => void;
}) {
  const tick = useLiveTick(ct.tvSymbol);
  const depth = useLiveDepth(ct.tvSymbol);
  const [chartInterval, setChartInterval] = React.useState("15minute");
  const [hoverOhlcv, setHoverOhlcv] = React.useState<{
    o: number;
    h: number;
    l: number;
    c: number;
    v: number;
  } | null>(null);
  const isIndex = /^(NIDX|BIDX):/i.test(ct.tvSymbol) || ct.tvSymbol === "NSE:NIFTY";
  const isMaybeOption = /^(NFO|BFO|MCX):/i.test(ct.tvSymbol) && /\b(CE|PE)\b|-CE$|-PE$/i.test(ct.label);

  // Pair an option chart with its underlying equity / nearest future order book
  const [undBook, setUndBook] = React.useState<{
    ws_token: string;
    trading_symbol: string;
    exchange: string;
    underlying: string;
    option_type: "CE" | "PE" | null;
    kind: "equity" | "future";
  } | null>(null);

  React.useEffect(() => {
    let active = true;
    setUndBook(null);
    if (!isMaybeOption) return;
    api
      .indstocksUnderlyingBook(ct.tvSymbol)
      .then((res) => {
        if (!active || !res?.found || !res.underlying) return;
        setUndBook(res.underlying);
        onSubscribeToken?.(res.underlying.ws_token);
      })
      .catch(() => {
        // non-fatal
      });
    return () => {
      active = false;
    };
  }, [ct.tvSymbol, isMaybeOption]);

  React.useEffect(() => {
    if (wsConnected && undBook?.ws_token) {
      onSubscribeToken?.(undBook.ws_token);
    }
  }, [wsConnected, undBook?.ws_token]);

  const undTick = useLiveTick(undBook?.ws_token || "");
  const undDepth = useLiveDepth(undBook?.ws_token || "");
  const undMicroRef = React.useRef<{ token: string; smooth: number | null }>({
    token: "",
    smooth: null,
  });
  if (undMicroRef.current.token !== (undBook?.ws_token || "")) {
    undMicroRef.current = { token: undBook?.ws_token || "", smooth: null };
  }
  let undBuyPct: number | null = null;
  let undBias: "BULL" | "BEAR" | "NEUTRAL" = "NEUTRAL";
  if (undBook && undDepth) {
    undBuyPct = Number(undDepth.buy_percentage ?? 50);
    if (undBuyPct >= 55) undBias = "BULL";
    else if (undBuyPct <= 45) undBias = "BEAR";
    if (undDepth?.bids?.length && undDepth?.asks?.length) {
      const ub0 = undDepth.bids[0];
      const ua0 = undDepth.asks[0];
      const ubP = Number(ub0.price || 0);
      const uaP = Number(ua0.price || 0);
      const ubQ = Number(ub0.quantity || 0);
      const uaQ = Number(ua0.quantity || 0);
      if (ubP > 0 && uaP > 0 && ubQ + uaQ > 0) {
        const rawUndMicro = (ubP * uaQ + uaP * ubQ) / (ubQ + uaQ);
        undMicroRef.current.smooth =
          undMicroRef.current.smooth === null
            ? rawUndMicro
            : undMicroRef.current.smooth * 0.8 + rawUndMicro * 0.2;
      }
    }
  }

  // Rolling 60s live Tick CVD + stabilized Order Flow state machine (in refs, zero extra renders)
  const cvdRef = React.useRef<{
    symbol: string;
    lastVol: number;
    lastLtp: number;
    samples: { t: number; delta: number }[];
  }>({
    symbol: ct.tvSymbol,
    lastVol: 0,
    lastLtp: 0,
    samples: [],
  });
  const flowRef = React.useRef<{
    symbol: string;
    smoothMicro: number | null;
    state: "BUY PRESSURE" | "SELL PRESSURE" | "BALANCED";
    stateSince: number;
    candidate: "BUY PRESSURE" | "SELL PRESSURE" | "BALANCED";
    candidateSince: number;
  }>({
    symbol: ct.tvSymbol,
    smoothMicro: null,
    state: "BALANCED",
    stateSince: 0,
    candidate: "BALANCED",
    candidateSince: 0,
  });

  if (cvdRef.current.symbol !== ct.tvSymbol) {
    cvdRef.current = { symbol: ct.tvSymbol, lastVol: 0, lastLtp: 0, samples: [] };
  }
  if (flowRef.current.symbol !== ct.tvSymbol) {
    flowRef.current = {
      symbol: ct.tvSymbol,
      smoothMicro: null,
      state: "BALANCED",
      stateSince: 0,
      candidate: "BALANCED",
      candidateSince: 0,
    };
  }

  const nowMs = Date.now();
  let cvd60s = 0;
  if (!isIndex && tick?.ltp !== undefined && tick?.ltp !== null) {
    const ltpNum = Number(tick.ltp);
    const volNum = Number(tick.volume ?? 0);
    const st = cvdRef.current;
    if (st.lastVol > 0 && volNum > st.lastVol && ltpNum > 0) {
      const dv = volNum - st.lastVol;
      const topBid = Number(depth?.bids?.[0]?.price ?? tick.bid ?? 0);
      const topAsk = Number(depth?.asks?.[0]?.price ?? tick.ask ?? 0);
      const sign =
        topAsk > 0 && ltpNum >= topAsk
          ? 1
          : topBid > 0 && ltpNum <= topBid
          ? -1
          : ltpNum > st.lastLtp
          ? 1
          : ltpNum < st.lastLtp
          ? -1
          : 0;
      if (sign !== 0) st.samples.push({ t: nowMs, delta: sign * dv });
    }
    st.lastVol = volNum;
    st.lastLtp = ltpNum;
    const cutoff = nowMs - 60_000;
    st.samples = st.samples.filter((s) => s.t >= cutoff);
    cvd60s = st.samples.reduce((acc, s) => acc + s.delta, 0);
  }

  // Smoothed Micro-price + debounced hysteresis Order Flow signal (fires once, holds steady)
  const fs = flowRef.current;
  let microPrice: number | null = fs.smoothMicro;
  let flowState: "BUY PRESSURE" | "SELL PRESSURE" | "BALANCED" = fs.state;
  if (!isIndex && depth?.bids?.length && depth?.asks?.length) {
    const b0 = depth.bids[0];
    const a0 = depth.asks[0];
    const bP = Number(b0.price || 0);
    const aP = Number(a0.price || 0);
    const bQ = Number(b0.quantity || 0);
    const aQ = Number(a0.quantity || 0);
    if (bP > 0 && aP > 0 && bQ + aQ > 0) {
      const rawMicro = (bP * aQ + aP * bQ) / (bQ + aQ);
      // EMA smooth micro-price so displayed value & skew don't twitch every tick
      fs.smoothMicro = fs.smoothMicro === null ? rawMicro : fs.smoothMicro * 0.8 + rawMicro * 0.2;
      microPrice = fs.smoothMicro;
      const mid = (bP + aP) / 2;
      const buyPct = Number(depth.buy_percentage ?? 50);

      // Strict entry thresholds vs wider exit hysteresis thresholds
      const wantBuy = buyPct >= 65 && microPrice > mid && cvd60s > 0;
      const wantSell = buyPct <= 35 && microPrice < mid && cvd60s < 0;
      const keepBuy = buyPct >= 55 && cvd60s >= 0;
      const keepSell = buyPct <= 45 && cvd60s <= 0;

      let target: "BUY PRESSURE" | "SELL PRESSURE" | "BALANCED" = "BALANCED";
      if (fs.state === "BUY PRESSURE") {
        target = wantSell ? "SELL PRESSURE" : keepBuy ? "BUY PRESSURE" : "BALANCED";
      } else if (fs.state === "SELL PRESSURE") {
        target = wantBuy ? "BUY PRESSURE" : keepSell ? "SELL PRESSURE" : "BALANCED";
      } else {
        target = wantBuy ? "BUY PRESSURE" : wantSell ? "SELL PRESSURE" : "BALANCED";
      }

      const CONFIRM_ENTER_MS = 5_000; // Must hold strong alignment for 5s before firing
      const CONFIRM_EXIT_MS = 3_000;  // Must weaken for 3s before resetting
      const MIN_HOLD_MS = 10_000;     // Keep confirmed signal steady for at least 10s

      if (target === fs.state) {
        fs.candidate = fs.state;
        fs.candidateSince = nowMs;
      } else {
        if (fs.candidate !== target) {
          fs.candidate = target;
          fs.candidateSince = nowMs;
        }
        const heldCandidate = nowMs - fs.candidateSince;
        const heldCurrent = nowMs - fs.stateSince;
        const needMs = target === "BALANCED" ? CONFIRM_EXIT_MS : CONFIRM_ENTER_MS;
        const canLeave = fs.state === "BALANCED" || heldCurrent >= MIN_HOLD_MS;
        if (heldCandidate >= needMs && canLeave) {
          fs.state = target;
          fs.stateSince = nowMs;
        }
      }
      flowState = fs.state;
    }
  }
  const heldSec = fs.state !== "BALANCED" && fs.stateSince > 0
    ? Math.max(1, Math.floor((nowMs - fs.stateSince) / 1000))
    : 0;

  // Cross-Book Alignment (option book/flow vs underlying equity/future book)
  let crossBook: "ALIGNED" | "DIVERGENT" | "NEUTRAL" = "NEUTRAL";
  const optBuyPct = depth ? Number(depth.buy_percentage ?? 50) : null;
  const optBias: "BULL" | "BEAR" | "NEUTRAL" =
    flowState === "BUY PRESSURE"
      ? "BULL"
      : flowState === "SELL PRESSURE"
      ? "BEAR"
      : optBuyPct !== null
      ? optBuyPct >= 55
        ? "BULL"
        : optBuyPct <= 45
        ? "BEAR"
        : "NEUTRAL"
      : "NEUTRAL";
  if (undBook && optBias !== "NEUTRAL" && undBias !== "NEUTRAL") {
    const optType = undBook.option_type || (/\bPE\b|-PE$/i.test(ct.label) ? "PE" : "CE");
    const optBull = optBias === "BULL";
    // CE moves with underlying; PE moves inverse to underlying
    const expectedUndBull = optType === "CE" ? optBull : !optBull;
    const actualUndBull = undBias === "BULL";
    crossBook = expectedUndBull === actualUndBull ? "ALIGNED" : "DIVERGENT";
  }
  return (
    <div
      className={`resize-both overflow-auto rounded-2xl border border-slate-200 bg-white p-4 shadow-sm ${
        ct.wide ? "w-full" : "mx-auto w-full max-w-6xl"
      }`}
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-bold text-slate-900">{ct.label}</span>
          <InstrumentPills wsToken={ct.tvSymbol} />
          <div className="flex items-center gap-1">
            {[
              { id: "1minute", label: "1m" },
              { id: "5minute", label: "5m" },
              { id: "15minute", label: "15m" },
              { id: "60minute", label: "1h" },
              { id: "1day", label: "1D" },
            ].map((iv) => (
              <button
                key={iv.id}
                type="button"
                onClick={() => setChartInterval(iv.id)}
                className={`rounded-lg px-2 py-0.5 text-[11px] font-semibold transition ${
                  chartInterval === iv.id
                    ? "bg-[#0D7C5D] text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {iv.label}
              </button>
            ))}
          </div>
          {tick?.ltp !== undefined && tick?.ltp !== null && (
            <span className="tabular-nums rounded-full bg-[#EBF6F2] px-2.5 py-0.5 text-xs font-bold text-[#0D7C5D]">
              LTP ₹{Number(tick.ltp).toLocaleString("en-IN")}
            </span>
          )}
          {hoverOhlcv && (
            <div className="tabular-nums flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] text-slate-600">
              <span>O <strong className="text-slate-900">{hoverOhlcv.o.toFixed(2)}</strong></span>
              <span>H <strong className="text-emerald-700">{hoverOhlcv.h.toFixed(2)}</strong></span>
              <span>L <strong className="text-rose-700">{hoverOhlcv.l.toFixed(2)}</strong></span>
              <span>C <strong className="text-slate-900">{hoverOhlcv.c.toFixed(2)}</strong></span>
              {hoverOhlcv.v > 0 && (
                <span>V <strong className="text-slate-800">{hoverOhlcv.v.toLocaleString("en-IN")}</strong></span>
              )}
            </div>
          )}
        </div>
        <span className="text-[10px] text-slate-400">
          Drag bottom-right corner to resize freely
        </span>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-4">
        <div className="xl:col-span-3">
          <TradingViewChart
            symbol={ct.tvSymbol}
            label={ct.label}
            darkMode={darkMode}
            height={ct.height}
            liveTick={tick}
            liveDepth={depth}
            orders={chartOrders}
            onOrderPlaced={refreshChartOrders}
            onNotify={showToast}
            interval={chartInterval}
            onIntervalChange={setChartInterval}
            onHoverOhlcv={setHoverOhlcv}
            ribbonExtras={
              !isIndex ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className="tabular-nums inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[10px] text-slate-600"
                    title="EMA-smoothed queue-weighted micro-price"
                  >
                    Micro{" "}
                    <strong className="text-slate-900">
                      {microPrice !== null ? `₹${microPrice.toFixed(2)}` : "—"}
                    </strong>
                  </span>
                  <span
                    className="tabular-nums inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[10px] text-slate-600"
                    title="Rolling 60s Tick CVD (buy volume - sell volume)"
                  >
                    CVD{" "}
                    <strong
                      className={
                        cvd60s > 0
                          ? "text-emerald-700"
                          : cvd60s < 0
                          ? "text-rose-700"
                          : "text-slate-500"
                      }
                    >
                      {cvd60s > 0 ? "+" : ""}
                      {cvd60s.toLocaleString("en-IN")}
                    </strong>
                  </span>
                  <span
                    className={`rounded-lg px-2 py-1 text-[10px] font-bold ${
                      flowState === "BUY PRESSURE"
                        ? "bg-emerald-50 text-emerald-700"
                        : flowState === "SELL PRESSURE"
                        ? "bg-rose-50 text-rose-700"
                        : "bg-slate-100 text-slate-600"
                    }`}
                    title="Stabilized with 5s confirmation, 10s hold, and hysteresis"
                  >
                    {flowState !== "BALANCED"
                      ? `${flowState} · ${heldSec >= 60 ? `${Math.floor(heldSec / 60)}m` : `${heldSec}s`}`
                      : "BALANCED"}
                  </span>
                  {undBook && (
                    <>
                      <span
                        className="tabular-nums inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[10px] text-slate-600"
                        title={`Paired ${undBook.kind}: ${undBook.trading_symbol} (${undBook.ws_token})`}
                      >
                        <span className="font-semibold text-slate-700">{undBook.underlying}</span>
                        <span className="rounded bg-slate-200/80 px-1 py-0.5 text-[8px] font-semibold uppercase text-slate-600">
                          {undBook.kind === "future" ? "FUT" : "EQ"}
                        </span>
                        <strong
                          className={
                            undBias === "BULL"
                              ? "text-emerald-700"
                              : undBias === "BEAR"
                              ? "text-rose-700"
                              : "text-slate-500"
                          }
                        >
                          {undBuyPct !== null
                            ? `${undBuyPct.toFixed(0)}%B · ${undBias}`
                            : undTick?.ltp
                            ? `₹${Number(undTick.ltp).toLocaleString("en-IN")}`
                            : "Connecting..."}
                        </strong>
                      </span>
                      <span
                        className={`rounded-lg px-2 py-1 text-[10px] font-bold ${
                          crossBook === "ALIGNED"
                            ? "bg-emerald-50 text-emerald-700"
                            : crossBook === "DIVERGENT"
                            ? "bg-amber-50 text-amber-700"
                            : "bg-slate-100 text-slate-600"
                        }`}
                        title="Compares option order flow against its underlying equity/future order book"
                      >
                        {crossBook === "ALIGNED"
                          ? "ALIGNED"
                          : crossBook === "DIVERGENT"
                          ? "DIVERGENT"
                          : "X-BOOK NEUTRAL"}
                      </span>
                    </>
                  )}
                </div>
              ) : null
            }
          />
        </div>

        <div className="space-y-4 xl:col-span-1">
          {!isIndex && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-semibold text-slate-900">Market Depth (5L)</span>
                <span className="text-[10px] text-slate-500">
                  {wsConnected ? "Live WS" : "Connecting"}
                </span>
              </div>
              {depth ? (
                <div className="space-y-2.5">
                  <div className="flex justify-between text-[10px] font-medium text-slate-500">
                    <span>Buy {depth.buy_percentage ?? 0}%</span>
                    <span>Sell {depth.sell_percentage ?? 0}%</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <div className="border-b border-emerald-200 pb-1 text-[10px] font-semibold text-emerald-700">
                        Bid (Qty)
                      </div>
                      {(depth.bids || []).slice(0, 5).map((b: any, i: number) => (
                        <div
                          key={i}
                          className="tabular-nums flex items-center justify-between whitespace-nowrap rounded bg-emerald-50 px-2 py-1 text-[11px]"
                        >
                          <span className="font-semibold text-emerald-800">₹{b.price}</span>
                          <span className="text-slate-600">{b.quantity}</span>
                        </div>
                      ))}
                    </div>
                    <div className="space-y-1">
                      <div className="border-b border-rose-200 pb-1 text-[10px] font-semibold text-rose-700">
                        Ask (Qty)
                      </div>
                      {(depth.asks || []).slice(0, 5).map((a: any, i: number) => (
                        <div
                          key={i}
                          className="tabular-nums flex items-center justify-between whitespace-nowrap rounded bg-rose-50 px-2 py-1 text-[11px]"
                        >
                          <span className="font-semibold text-rose-800">₹{a.price}</span>
                          <span className="text-slate-600">{a.quantity}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="tabular-nums flex justify-between border-t border-slate-200 pt-2 text-[10px] text-slate-500">
                    <span>Total B: {Number(depth.total_buy_qty || 0).toLocaleString("en-IN")}</span>
                    <span>Total S: {Number(depth.total_sell_qty || 0).toLocaleString("en-IN")}</span>
                  </div>
                </div>
              ) : (
                <div className="py-6 text-center text-[11px] text-slate-400">
                  Waiting for live 5-level depth ticks...
                  {tick?.bid !== undefined && (
                    <div className="tabular-nums mt-3 space-y-1 text-slate-600">
                      <div>Top Bid: <strong className="text-emerald-700">₹{tick.bid}</strong></div>
                      <div>Top Ask: <strong className="text-rose-700">₹{tick.ask}</strong></div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <LivePositionsCard
            chartOrders={chartOrders}
            openChartTab={openChartTab}
            refreshChartOrders={refreshChartOrders}
            showToast={showToast}
          />
        </div>
      </div>
    </div>
  );
}

function LiveOptionChainMerger({
  optChain,
  children,
}: {
  optChain: any;
  children: (merged: any) => React.ReactNode;
}) {
  useLiveTickVersion();
  const liveMergedChain = {
    ...optChain,
    strikes: (optChain.strikes || []).map((row: any) => {
      const ceTick = row.ce?.instrument_id ? getLiveTick(row.ce.instrument_id) : undefined;
      const peTick = row.pe?.instrument_id ? getLiveTick(row.pe.instrument_id) : undefined;
      return {
        ...row,
        ce: row.ce
          ? { ...row.ce, ltp: ceTick?.ltp ?? row.ce.ltp, oi: ceTick?.oi ?? row.ce.oi }
          : null,
        pe: row.pe
          ? { ...row.pe, ltp: peTick?.ltp ?? row.pe.ltp, oi: peTick?.oi ?? row.pe.oi }
          : null,
      };
    }),
  };
  return <>{children(liveMergedChain)}</>;
}

function InstrumentPills({
  source,
  instrumentType,
  exchange,
  wsToken,
}: {
  source?: string;
  instrumentType?: string;
  exchange?: string;
  wsToken?: string;
}) {
  const it = String(instrumentType || "").toUpperCase();
  const src = String(source || "").toLowerCase();
  const prefix = wsToken && wsToken.includes(":") ? wsToken.split(":")[0].toUpperCase() : "";

  let typeLabel = "Equity";
  let typeCls = "bg-emerald-50 text-emerald-700 border-emerald-200/80";
  if (it.startsWith("OPT") || prefix === "NFO" && (it.includes("OPT") || !it)) {
    typeLabel = "Option";
    typeCls = "bg-amber-50 text-amber-700 border-amber-200/80";
  } else if (it.startsWith("FUT")) {
    typeLabel = "Future";
    typeCls = "bg-sky-50 text-sky-700 border-sky-200/80";
  } else if (src === "index" || prefix === "NIDX" || prefix === "BIDX") {
    typeLabel = "Index";
    typeCls = "bg-sky-50 text-sky-700 border-sky-200/80";
  } else if (src === "fno" || src === "mcx") {
    typeLabel = "Option";
    typeCls = "bg-amber-50 text-amber-700 border-amber-200/80";
  }

  const exLabel = String(exchange || (prefix === "BIDX" ? "BSE" : prefix === "NIDX" ? "NSE" : prefix || "NSE")).toUpperCase();
  return (
    <span className="inline-flex items-center gap-1">
      <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${typeCls}`}>
        {typeLabel}
      </span>
      <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
        {exLabel}
      </span>
    </span>
  );
}

export default function TradePilotWorkspace() {
  const [tab, setTab] = useState<Tab>("copilot");
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [expandedTraces, setExpandedTraces] = useState<Record<number, boolean>>({});
  const [input, setInput] = useState("");
  const chatHistoryIdxRef = React.useRef<number>(-1);
  const [sending, setSending] = useState(false);
  const [listening, setListening] = useState(false);

  const [marketSymbol, setMarketSymbol] = useState("RELIANCE");
  const [quoteData, setQuoteData] = useState<any>(null);
  const [depthData, setDepthData] = useState<any>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchSegment, setSearchSegment] = useState("");
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [wsStatus, setWsStatus] = useState<{ connected: boolean; source: string; note?: string }>({
    connected: false,
    source: "disconnected",
  });
  const [subscribedTokens, setSubscribedTokens] = useState<string[]>(["NIDX:40000001", "NSE:2885"]);
  const [tokenLabels, setTokenLabels] = useState<Record<string, string>>({
    "NIDX:40000001": "NIFTY 50",
    "NSE:2885": "RELIANCE-EQ",
  });
  const [watchlist, setWatchlist] = useState<WatchlistItem[]>([
    { ws_token: "NIDX:40000001", trading_symbol: "NIFTY 50", exchange: "NSE", name: "NIFTY 50 Index" },
    { ws_token: "NSE:2885", trading_symbol: "RELIANCE-EQ", exchange: "NSE", name: "Reliance Industries" },
  ]);
  const [chartTabs, setChartTabs] = useState<ChartTab[]>([
    { id: "NIDX:40000001", label: "NIFTY 50", tvSymbol: "NIDX:40000001", height: 500, wide: true },
  ]);
  const [activeChartId, setActiveChartId] = useState<string>("NIDX:40000001");
  const [showChartSearch, setShowChartSearch] = useState(false);
  const [chartSearchQuery, setChartSearchQuery] = useState("");
  const [chartSearchResults, setChartSearchResults] = useState<any[]>([]);
  const [indstocksInfo, setIndstocksInfo] = useState<any>(null);
  const wsRef = React.useRef<WebSocket | null>(null);
  const tickBufferRef = React.useRef<Record<string, any>>({});
  const depthBufferRef = React.useRef<Record<string, any>>({});
  const searchTimerRef = React.useRef<number | null>(null);
  const chartSearchTimerRef = React.useRef<number | null>(null);
  const watchlistRef = React.useRef<WatchlistItem[]>([]);
  const chartTabsRef = React.useRef<ChartTab[]>([]);
  const chartOrdersRef = React.useRef<any[]>([]);
  const activeChartIdRef = React.useRef<string>("");

  const [optUnderlying, setOptUnderlying] = useState("NIFTY");
  const [optTabs, setOptTabs] = useState<string[]>(["NIFTY", "BANKNIFTY", "RELIANCE"]);
  const [showOptSearch, setShowOptSearch] = useState(false);
  const [optSearchQuery, setOptSearchQuery] = useState("");
  const [optUnderlyings, setOptUnderlyings] = useState<{ symbol: string; category: string; lot_size?: number }[]>([]);
  const [optChain, setOptChain] = useState<any>(null);

  const [commoditySymbol, setCommoditySymbol] = useState<string>("GOLD");
  const [commodityUnderlyings, setCommodityUnderlyings] = useState<
    { symbol: string; count: number; has_options: boolean; lot_size: number }[]
  >([]);
  const [commodityMonth, setCommodityMonth] = useState<string>("");
  const [commodityData, setCommodityData] = useState<any>(null);
  const [commodityChain, setCommodityChain] = useState<any>(null);

  const [stratData, setStratData] = useState<any>(null);
  const [portfolioData, setPortfolioData] = useState<any>(null);

  const [drafts, setDrafts] = useState<any[]>([]);
  const [draftForm, setDraftForm] = useState({
    instrument_id: "NSE:EQ:RELIANCE",
    side: "BUY",
    quantity: 25,
    order_type: "LIMIT",
    price: "1280.00",
    product: "CNC",
  });

  const [prefs, setPrefs] = useState<TraderPreferences | null>(null);
  const [prefsSaved, setPrefsSaved] = useState(false);

  const [opsData, setOpsData] = useState<any>(null);
  const [indmoneyStatus, setIndmoneyStatus] = useState<any>(null);
  const [totpMpin, setTotpMpin] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [totpClientId, setTotpClientId] = useState("");
  const [manualAccessToken, setManualAccessToken] = useState("");
  const [totpMsg, setTotpMsg] = useState<string | null>(null);
  const [wsEnabled, setWsEnabled] = useState(true);
  const lastWsToastRef = React.useRef<number>(0);
  const [darkMode, setDarkMode] = useState(false);
  const [authUser, setAuthUser] = useState<{ user_id: string; email: string; name: string; paper_balance: number; authenticated?: boolean } | null>(null);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [showSignOutModal, setShowSignOutModal] = useState(false);
  const [chartOrders, setChartOrders] = useState<any[]>([]);
  const [toast, setToast] = useState<{ message: string; tone: "buy" | "sell" | "info" } | null>(null);
  const toastTimerRef = React.useRef<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const showToast = (message: string, tone: "buy" | "sell" | "info" = "info") => {
    setToast({ message, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 5000);
  };

  const refreshChartOrders = async () => {
    try {
      const res = await api.listPaperOrders();
      setChartOrders(res?.orders || []);
    } catch {
      // ignore when unauthenticated or backend offline
    }
  };

  useEffect(() => {
    const saved = window.localStorage.getItem("tradepilot-theme");
    const isDark = saved === "dark";
    setDarkMode(isDark);
    document.documentElement.classList.toggle("dark", isDark);

    try {
      const savedWl = window.localStorage.getItem("tradepilot-watchlist");
      if (savedWl) {
        const parsedWl = (JSON.parse(savedWl) as WatchlistItem[]).map((w) =>
          w.ws_token === "BSE:532955" && w.trading_symbol === "RECLTD"
            ? { ...w, ws_token: "NSE:15355", exchange: "NSE" }
            : w
        );
        setWatchlist(parsedWl);
      }
      const savedCharts = window.localStorage.getItem("tradepilot-charts");
      if (savedCharts) {
        const parsed = (JSON.parse(savedCharts) as ChartTab[])
          .filter((t) => t.tvSymbol && t.tvSymbol.includes(":") && /\d/.test(t.tvSymbol))
          .map((t) =>
            t.tvSymbol === "BSE:532955" && t.label === "RECLTD"
              ? { ...t, id: "NSE:15355", tvSymbol: "NSE:15355" }
              : t
          );
        if (parsed.length > 0) {
          setChartTabs(parsed);
          setActiveChartId(parsed[0].id);
        }
      }
    } catch {
      // ignore invalid localStorage
    }
    api.indmoneyStatus().then(setIndmoneyStatus).catch(() => {});
    api.optionUnderlyings().then((list) => {
      if (Array.isArray(list) && list.length > 0) setOptUnderlyings(list);
    }).catch(() => {});
    refreshChartOrders();
    if (getAuthToken()) {
      api.me().then(setAuthUser).catch(() => setAuthToken(null));
    }
  }, []);

  useEffect(() => {
    window.localStorage.setItem("tradepilot-watchlist", JSON.stringify(watchlist));
  }, [watchlist]);

  useEffect(() => {
    window.localStorage.setItem("tradepilot-charts", JSON.stringify(chartTabs));
  }, [chartTabs]);

  const addToWatchlist = (item: WatchlistItem) => {
    setWatchlist((prev) =>
      prev.some((w) => w.ws_token === item.ws_token) ? prev : [...prev, item]
    );
  };

  const removeFromWatchlist = (wsToken: string) => {
    setWatchlist((prev) => prev.filter((w) => w.ws_token !== wsToken));
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      const stillOpen = chartTabs.some((c) => c.tvSymbol === wsToken);
      if (!stillOpen) {
        wsRef.current.send(JSON.stringify({ action: "unsubscribe", instruments: [wsToken] }));
      }
    }
  };

  const openChartTab = (label: string, wsToken: string) => {
    setChartTabs((prev) => {
      if (prev.some((t) => t.id === wsToken)) return prev;
      return [...prev, { id: wsToken, label, tvSymbol: wsToken, height: 500, wide: true }];
    });
    setActiveChartId(wsToken);
    setTab("charts");
  };

  const closeChartTab = (id: string) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      const stillInWatchlist = watchlist.some((w) => w.ws_token === id);
      if (!stillInWatchlist) {
        wsRef.current.send(JSON.stringify({ action: "unsubscribe", instruments: [id] }));
      }
    }
    setChartTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (activeChartId === id) {
        setActiveChartId(next[0]?.id || "");
      }
      return next;
    });
  };

  const updateChartTab = (id: string, patch: Partial<ChartTab>) => {
    setChartTabs((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  };

  const toggleDarkMode = () => {
    const next = !darkMode;
    setDarkMode(next);
    document.documentElement.classList.toggle("dark", next);
    window.localStorage.setItem("tradepilot-theme", next ? "dark" : "light");
  };

  const loadTab = async (target: Tab) => {
    setErrorMsg(null);
    try {
      if (target === "market") {
        const [q, d, st] = await Promise.all([
          api.quote(marketSymbol),
          api.depth(marketSymbol),
          api.indstocksStatus(),
        ]);
        setQuoteData(q);
        setDepthData(d);
        setIndstocksInfo(st);
      } else if (target === "charts") {
        await refreshChartOrders();
      } else if (target === "options") {
        setOptChain(await api.optionChain(optUnderlying));
      } else if (target === "commodities") {
        const [listRes, cd, cc] = await Promise.all([
          api.indstocksCommodityUnderlyings().catch(() => null),
          api.indstocksCommodities(commoditySymbol, commodityMonth || undefined),
          api.optionChain(commoditySymbol).catch(() => null),
        ]);
        if (listRes?.underlyings?.length) setCommodityUnderlyings(listRes.underlyings);
        setCommodityData(cd);
        setCommodityChain(cc);
      } else if (target === "strategy") {
        setStratData(await api.compareStrategies("NIFTY", ["bull call spread", "bull put spread"]));
      } else if (target === "portfolio") {
        const [pf, po] = await Promise.all([
          api.portfolioSummary(),
          api.listPaperOrders().catch(() => null),
        ]);
        setPortfolioData({ ...pf, dbPaper: po });
      } else if (target === "drafts") {
        setDrafts(await api.listDrafts());
      } else if (target === "preferences") {
        setPrefs(await api.getPreferences());
      } else if (target === "ops") {
        // Render INDmoney & INDstocks status immediately (~1ms) without waiting on ops/status
        const [ind, inds] = await Promise.all([
          api.indmoneyStatus(),
          api.indstocksStatus(),
        ]);
        setIndmoneyStatus(ind);
        setIndstocksInfo(inds);
        api.opsStatus().then(setOpsData).catch(() => {});
      }
    } catch (err: any) {
      setErrorMsg(err?.message || "Couldn't reach the TradePilot backend on port 8000.");
    }
  };

  useEffect(() => {
    if (tab !== "copilot") loadTab(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  // Always-on background singleton WebSocket across the entire app session.
  // Stays connected when switching between tabs and auto-reconnects if backend restarts!
  useEffect(() => {
    watchlistRef.current = watchlist;
  }, [watchlist]);
  useEffect(() => {
    chartTabsRef.current = chartTabs;
  }, [chartTabs]);
  useEffect(() => {
    chartOrdersRef.current = chartOrders;
  }, [chartOrders]);
  useEffect(() => {
    activeChartIdRef.current = activeChartId;
  }, [activeChartId]);

  useEffect(() => {
    if (!wsEnabled) {
      wsRef.current?.close();
      wsRef.current = null;
      setWsStatus({ connected: false, source: "paused", note: "Paused by user" });
      return;
    }
    const wsUrl = API_BASE.replace(/^http/, "ws") + "/api/v1/ws/prices";
    let disposed = false;
    let reconnectTimer: number | null = null;
    let retryDelay = 1000;

    // Coalesce incoming WS frames and publish to the external store at ~6.6 updates/sec (150ms)
    // without re-rendering the root TradePilotWorkspace component!
    const flushTimer = window.setInterval(() => {
      if (Object.keys(tickBufferRef.current).length > 0) {
        const batch = tickBufferRef.current;
        tickBufferRef.current = {};
        publishTicks(batch);
      }
      if (Object.keys(depthBufferRef.current).length > 0) {
        const batch = depthBufferRef.current;
        depthBufferRef.current = {};
        publishDepths(batch);
      }
    }, 150);

    const sendSubscribe = (ws: WebSocket, tokens: string[]) => {
      const idxTokens = tokens.filter((t) => /^(NIDX|BIDX):/i.test(t));
      const otherTokens = tokens.filter((t) => !/^(NIDX|BIDX):/i.test(t));
      if (idxTokens.length > 0) {
        ws.send(JSON.stringify({ action: "subscribe", mode: "quote", instruments: idxTokens }));
      }
      if (otherTokens.length > 0) {
        ws.send(JSON.stringify({ action: "subscribe", mode: "full", instruments: otherTokens }));
        ws.send(JSON.stringify({ action: "subscribe", mode: "depth", level: 5, instruments: otherTokens }));
      }
    };

    const connect = () => {
      if (disposed) return;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        retryDelay = 1000;
        const tokens = Array.from(
          new Set([
            ...watchlistRef.current.map((w) => w.ws_token),
            ...chartTabsRef.current.map((c) => c.tvSymbol),
            ...(activeChartIdRef.current ? [activeChartIdRef.current] : []),
            ...chartOrdersRef.current
              .filter((o) => o.status === "executed" || o.status === "awaiting")
              .map((o) => String(o.instrument_id || ""))
              .filter(Boolean),
          ])
        );
        if (tokens.length > 0) sendSubscribe(ws, tokens);
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === "status") {
            setWsStatus({ connected: !!msg.connected, source: msg.source || "unknown", note: msg.note });
            if (msg.source === "simulated_stream" && Date.now() - lastWsToastRef.current > 25000) {
              lastWsToastRef.current = Date.now();
              showToast(
                "No INDstocks Access Token set — enter Access Token or Client ID, MPIN & TOTP in Connections for live feed.",
                "info"
              );
            }
          } else if (msg.type === "error") {
            setWsStatus((s) => ({ ...s, connected: false, note: msg.message }));
            if (Date.now() - lastWsToastRef.current > 20000) {
              lastWsToastRef.current = Date.now();
              showToast(
                msg.message || "Live feed error — check Access Token / MPIN / TOTP in Connections.",
                "sell"
              );
            }
          } else if (msg.type === "order_event") {
            refreshChartOrders();
            const tone =
              msg.event === "tp_hit" || msg.event === "limit_filled" ? "buy" : "sell";
            showToast(msg.message || "Paper order updated", tone);
          } else if (msg.type === "tick") {
            const rawId = String(msg.instrument || msg.payload?.instrument || "");
            if (!rawId) return;
            const bare = rawId.includes(":") ? rawId.split(":")[1] : rawId;
            if (msg.mode === "depth" && msg.payload?.data) {
              depthBufferRef.current[rawId] = msg.payload.data;
              depthBufferRef.current[bare] = msg.payload.data;
            } else {
              tickBufferRef.current[rawId] = msg;
              tickBufferRef.current[bare] = msg;
            }
          }
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        setWsStatus((s) => ({ ...s, connected: false }));
        if (!disposed) {
          const wait = retryDelay;
          retryDelay = Math.min(retryDelay * 2, 5000);
          reconnectTimer = window.setTimeout(connect, wait);
        }
      };

      ws.onerror = () => {
        // onclose will trigger reconnect
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      window.clearInterval(flushTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsEnabled]);

  // Keep open paper position instruments subscribed over the singleton WS for live P&L
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !chartOrders.length) return;
    const openTokens = Array.from(
      new Set(
        chartOrders
          .filter((o) => o.status === "executed" || o.status === "awaiting")
          .map((o) => String(o.instrument_id || ""))
          .filter(Boolean)
      )
    );
    if (!openTokens.length) return;
    const idxTokens = openTokens.filter((t) => /^(NIDX|BIDX):/i.test(t));
    const otherTokens = openTokens.filter((t) => !/^(NIDX|BIDX):/i.test(t));
    if (idxTokens.length > 0) {
      ws.send(JSON.stringify({ action: "subscribe", mode: "quote", instruments: idxTokens }));
    }
    if (otherTokens.length > 0) {
      ws.send(JSON.stringify({ action: "subscribe", mode: "full", instruments: otherTokens }));
    }
  }, [chartOrders, wsStatus.connected]);

  // Hybrid Option Chain: subscribe all visible CE/PE strikes to the singleton WS hub
  // on both Option Chain and Commodities tabs so LTP & OI tick live.
  useEffect(() => {
    const activeChain =
      tab === "options" ? optChain : tab === "commodities" ? commodityChain : null;
    if (!activeChain?.strikes?.length) return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    const legTokens: string[] = [];
    for (const s of activeChain.strikes) {
      if (s.ce?.instrument_id) legTokens.push(s.ce.instrument_id);
      if (s.pe?.instrument_id) legTokens.push(s.pe.instrument_id);
    }
    if (!legTokens.length) return;

    ws.send(JSON.stringify({ action: "subscribe", mode: "full", instruments: legTokens }));
    return () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ action: "unsubscribe", instruments: legTokens }));
      }
    };
  }, [tab, optChain, commodityChain, wsStatus.connected]);

  // Send incremental subscribe over the existing socket when opening a new chart/switching tab
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !activeChartId) return;
    const isIdx = /^(NIDX|BIDX):/i.test(activeChartId);
    if (isIdx) {
      ws.send(JSON.stringify({ action: "subscribe", mode: "quote", instruments: [activeChartId] }));
    } else {
      ws.send(JSON.stringify({ action: "subscribe", mode: "full", instruments: [activeChartId] }));
      ws.send(JSON.stringify({ action: "subscribe", mode: "depth", level: 5, instruments: [activeChartId] }));
    }
  }, [activeChartId]);

  const handleChartSearch = (q: string) => {
    setChartSearchQuery(q);
    if (chartSearchTimerRef.current) window.clearTimeout(chartSearchTimerRef.current);
    if (!q.trim()) {
      setChartSearchResults([]);
      return;
    }
    chartSearchTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await api.indstocksSearch(q);
        setChartSearchResults(res.results || []);
      } catch {
        setChartSearchResults([]);
      }
    }, 150);
  };

  const handleInstrumentSearch = (q: string, seg: string) => {
    setSearchQuery(q);
    setSearchSegment(seg);
    if (searchTimerRef.current) window.clearTimeout(searchTimerRef.current);
    if (!q.trim()) {
      setSearchResults([]);
      return;
    }
    searchTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await api.indstocksSearch(q, seg || undefined);
        setSearchResults(res.results || []);
        setIndstocksInfo(res.status);
      } catch {
        setSearchResults([]);
      }
    }, 150);
  };

  const subscribeToken = (wsToken: string, label?: string) => {
    if (label) {
      setTokenLabels((prev) => ({ ...prev, [wsToken]: label }));
    }
    if (!subscribedTokens.includes(wsToken)) {
      setSubscribedTokens((prev) => [...prev, wsToken]);
    }
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      const mode = /^(NIDX|BIDX):/i.test(wsToken) ? "ltp" : "full";
      wsRef.current.send(JSON.stringify({ action: "subscribe", mode, instruments: [wsToken] }));
    }
  };

  const sendMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setErrorMsg(null);
    setSending(true);
    setInput("");
    setMessages((prev) => [...prev, { role: "user", content: trimmed }]);
    try {
      const res = await api.chat(trimmed, sessionId);
      setSessionId(res.session_id);
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: res.message,
          cards: res.cards,
          warnings: res.warnings,
          toolCalls: res.tool_calls,
          traceId: res.trace_id,
        },
      ]);
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: "I couldn't reach the backend right now. Please make sure the FastAPI server is running on port 8000.",
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  const toggleVoice = () => {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      setErrorMsg("Voice input isn't supported in this browser — feel free to type your question.");
      return;
    }
    if (listening) {
      setListening(false);
      return;
    }
    const rec = new SpeechRec();
    rec.lang = prefs?.preferred_language || "en-IN";
    rec.interimResults = false;
    setListening(true);
    rec.onresult = (event: any) => {
      const transcript = event.results?.[0]?.[0]?.transcript;
      setListening(false);
      if (transcript) sendMessage(transcript);
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    rec.start();
  };

  const handleCreateDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    try {
      await api.createDraft({
        instrument_id: draftForm.instrument_id,
        side: draftForm.side,
        quantity: Number(draftForm.quantity),
        order_type: draftForm.order_type,
        price: draftForm.order_type === "LIMIT" ? draftForm.price : null,
        product: draftForm.product,
        account_mode: "paper",
      });
      setDrafts(await api.listDrafts());
    } catch (err: any) {
      setErrorMsg(err?.message || "Couldn't create order draft.");
    }
  };

  const handleToggleOutage = async (next: boolean) => {
    await api.simulateOutage(next);
    setOpsData(await api.opsStatus());
  };

  const handleSavePrefs = async () => {
    if (!prefs) return;
    const saved = await api.updatePreferences({
      preferred_language: prefs.preferred_language,
      preferred_response_detail: prefs.preferred_response_detail,
      preferred_chart_interval: prefs.preferred_chart_interval,
      preferred_display_units: prefs.preferred_display_units,
      voice_enabled: prefs.voice_enabled,
    });
    setPrefs(saved);
    setPrefsSaved(true);
    setTimeout(() => setPrefsSaved(false), 2000);
  };

  const navItems: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: "copilot", label: "Assistant", icon: <MessageSquare className="h-4 w-4" /> },
    { id: "market", label: "Markets", icon: <TrendingUp className="h-4 w-4" /> },
    { id: "charts", label: `Charts${chartTabs.length ? ` (${chartTabs.length})` : ""}`, icon: <CandlestickChart className="h-4 w-4" /> },
    { id: "options", label: "Option Chain", icon: <Layers className="h-4 w-4" /> },
    { id: "commodities", label: "Commodities", icon: <Flame className="h-4 w-4" /> },
    { id: "strategy", label: "Strategies", icon: <BarChart3 className="h-4 w-4" /> },
    { id: "orders", label: "Orders", icon: <FileText className="h-4 w-4" /> },
    { id: "portfolio", label: "Portfolio", icon: <Briefcase className="h-4 w-4" /> },
    { id: "drafts", label: "Order Drafts", icon: <FileText className="h-4 w-4" /> },
    { id: "preferences", label: "Preferences", icon: <Settings className="h-4 w-4" /> },
    { id: "ops", label: "Connections", icon: <Activity className="h-4 w-4" /> },
  ];

  const activeTitle = navItems.find((n) => n.id === tab)?.label || "Assistant";

  return (
    <div className="flex min-h-screen flex-col bg-[#F6F7F9] text-slate-900 md:flex-row">
      {/* Sidebar */}
      <aside className="w-full border-b border-slate-200 bg-white p-4 md:w-64 md:border-b-0 md:border-r md:p-5">
        <div className="mb-6 flex items-center gap-3 px-1">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#0D7C5D] text-white shadow-sm">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <div className="text-[15px] font-bold tracking-tight text-slate-900">TradePilot</div>
            <div className="text-[11px] font-medium text-slate-500">NSE trading companion</div>
          </div>
        </div>

        <nav className="flex gap-1 overflow-x-auto md:flex-col">
          {navItems.map((item) => (
            <button
              key={item.id}
              onClick={() => setTab(item.id)}
              className={`flex shrink-0 items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-[13px] font-medium transition ${
                tab === item.id
                  ? "bg-[#EBF6F2] text-[#0D7C5D]"
                  : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="mt-8 hidden space-y-1.5 rounded-2xl border border-emerald-200/80 bg-[#EBF6F2] p-3.5 md:block">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#0D7C5D]">
            <ShieldCheck className="h-4 w-4" />
            Safe Paper Mode
          </div>
          <p className="text-[11px] leading-relaxed text-emerald-900/80">
            TradePilot reads data and prepares drafts for you — it never places live orders.
          </p>
        </div>
        <div
          className={`mt-2 border-t px-1 pt-2.5 text-center text-[10px] leading-snug ${
            darkMode ? "border-slate-800 text-slate-400" : "border-slate-200 text-slate-500"
          }`}
        >
          © {new Date().getFullYear()} Created by{" "}
          <span className={darkMode ? "font-semibold text-slate-200" : "font-semibold text-slate-700"}>
            Aniket Wani
          </span>
          <br />
          All rights reserved.
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex flex-1 flex-col">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white/80 px-5 py-3.5 backdrop-blur md:px-8">
          <div>
            <h1 className="text-base font-bold tracking-tight text-slate-900">{activeTitle}</h1>
            <p className="text-[11px] text-slate-500">
              {tab === "copilot"
                ? "Ask in plain English about NSE markets, options, strategies, or your portfolio"
                : "Read-only & draft-only workspace"}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={wsEnabled}
              onClick={async () => {
                if (wsEnabled) {
                  setWsEnabled(false);
                  try {
                    await api.indstocksWsDisconnect();
                  } catch {
                    // ignore if backend offline
                  }
                  showToast("All WebSocket connections closed", "info");
                } else {
                  setWsEnabled(true);
                  showToast("Reconnecting live WebSocket feed...", "info");
                }
              }}
              title={wsEnabled ? "Turn off to close all WebSocket connections" : "Turn on to reconnect live WebSocket feed"}
              className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50"
            >
              <span>{!wsEnabled ? "Feed Off" : wsStatus.connected ? "Live Feed" : "Feed Error"}</span>
              <span
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                  !wsEnabled
                    ? "bg-slate-300"
                    : wsStatus.connected
                    ? "bg-[#0D7C5D]"
                    : "bg-amber-500"
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                    wsEnabled ? "translate-x-4" : "translate-x-1"
                  }`}
                />
              </span>
            </button>
            <button
              onClick={toggleDarkMode}
              title={darkMode ? "Switch to light mode" : "Switch to dark mode"}
              aria-label="Toggle dark mode"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 shadow-sm transition hover:bg-slate-50"
            >
              {darkMode ? <Sun className="h-4 w-4 text-amber-400" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              onClick={() => setTab("ops")}
              className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 shadow-sm transition hover:bg-slate-50"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  indmoneyStatus?.oauth?.connected ? "bg-emerald-500" : "bg-amber-400"
                }`}
              />
              {indmoneyStatus?.oauth?.connected ? "INDmoney connected" : "Connect INDmoney"}
            </button>
            {authUser?.authenticated ? (
              <button
                onClick={() => setShowSignOutModal(true)}
                className="rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 shadow-sm hover:bg-slate-50"
                title={authUser.email}
              >
                {authUser.name} · Sign out
              </button>
            ) : (
              <a
                href="/login"
                className="rounded-full bg-[#0D7C5D] px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-[#0A664C]"
              >
                Sign In
              </a>
            )}
          </div>
        </header>

        <div className="flex flex-1 flex-col p-5 md:p-8">
          {errorMsg && (
            <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800">
              {errorMsg}
            </div>
          )}

          {/* ASSISTANT */}
          {tab === "copilot" && (
            <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-5">
              {messages.length === 0 ? (
                <div className="flex flex-1 flex-col justify-center py-8">
                  <div className="mb-8 text-center">
                    <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#EBF6F2] text-[#0D7C5D]">
                      <Sparkles className="h-5 w-5" />
                    </div>
                    <h2 className="text-2xl font-bold tracking-tight text-slate-900">
                      Good to see you. What are we looking at today?
                    </h2>
                    <p className="mx-auto mt-2 max-w-md text-sm text-slate-500">
                      I&apos;ll fetch market data, analyze option strategies, or prepare an order draft for your review.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {STARTER_CARDS.map((card) => {
                      const Icon = card.icon;
                      return (
                        <button
                          key={card.title}
                          onClick={() => sendMessage(card.prompt)}
                          className="group rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm transition hover:border-[#0D7C5D]/40 hover:shadow-md"
                        >
                          <div className="mb-1.5 flex items-center gap-2 text-sm font-semibold text-slate-900">
                            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#EBF6F2] text-[#0D7C5D]">
                              <Icon className="h-4 w-4" />
                            </span>
                            {card.title}
                          </div>
                          <p className="text-xs leading-relaxed text-slate-500">{card.subtitle}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="flex-1 space-y-4 overflow-y-auto pr-1 max-h-[64vh]">
                  {messages.map((m, idx) => {
                    const showDetails = !!expandedTraces[idx];
                    return (
                      <div
                        key={idx}
                        className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
                      >
                        <div
                          className={`rounded-2xl px-4 py-3.5 text-sm leading-relaxed ${
                            m.role === "user"
                              ? "max-w-xl bg-[#0D7C5D] text-white shadow-sm"
                              : "w-full border border-slate-200 bg-white text-slate-800 shadow-sm"
                          }`}
                        >
                          <div className={m.role === "assistant" ? "" : "whitespace-pre-wrap"}>
                            {m.role === "assistant" ? renderInlineFormatted(m.content) : m.content}
                          </div>
                          {m.cards?.map((card, ci) => (
                            <StructuredCardRenderer key={ci} card={card} />
                          ))}
                          {m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0 && (
                            <div className="mt-3 border-t border-slate-100 pt-2">
                              <button
                                onClick={() =>
                                  setExpandedTraces((prev) => ({ ...prev, [idx]: !prev[idx] }))
                                }
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-800"
                              >
                                {showDetails ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                                {showDetails
                                  ? "Hide details"
                                  : `How I got this (${m.toolCalls.length} source${m.toolCalls.length > 1 ? "s" : ""})`}
                              </button>
                              {showDetails && (
                                <div className="mt-2 flex flex-wrap gap-1.5">
                                  {m.toolCalls.map((tc, i) => (
                                    <span
                                      key={i}
                                      className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[10px] text-slate-600"
                                    >
                                      {tc.tool} · {tc.latency_ms}ms
                                    </span>
                                  ))}
                                  {m.traceId && (
                                    <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[10px] text-slate-400">
                                      {m.traceId}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {sending && (
                    <div className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-500 shadow-sm">
                      <span className="h-2 w-2 animate-pulse rounded-full bg-[#0D7C5D]" />
                      Thinking and checking market data...
                    </div>
                  )}
                </div>
              )}

              {/* Composer */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  chatHistoryIdxRef.current = -1;
                  sendMessage(input);
                }}
                className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-white p-2 shadow-sm focus-within:border-[#0D7C5D]/60 focus-within:ring-2 focus-within:ring-[#0D7C5D]/10"
              >
                <button
                  type="button"
                  onClick={toggleVoice}
                  title="Speak your question"
                  className={`rounded-xl p-2.5 transition ${
                    listening
                      ? "bg-rose-50 text-rose-600"
                      : "text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                  }`}
                >
                  {listening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                </button>
                <input
                  value={input}
                  onChange={(e) => {
                    chatHistoryIdxRef.current = -1;
                    setInput(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                    const userMsgs = messages
                      .filter((m) => m.role === "user" && m.content.trim())
                      .map((m) => m.content);
                    if (userMsgs.length === 0) return;
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      const nextIdx = Math.min(chatHistoryIdxRef.current + 1, userMsgs.length - 1);
                      chatHistoryIdxRef.current = nextIdx;
                      setInput(userMsgs[userMsgs.length - 1 - nextIdx]);
                    } else if (e.key === "ArrowDown" && chatHistoryIdxRef.current >= 0) {
                      e.preventDefault();
                      const nextIdx = chatHistoryIdxRef.current - 1;
                      chatHistoryIdxRef.current = nextIdx;
                      setInput(nextIdx < 0 ? "" : userMsgs[userMsgs.length - 1 - nextIdx]);
                    }
                  }}
                  placeholder="Ask about a stock, option chain, strategy, or portfolio..."
                  className="flex-1 bg-transparent px-2 py-2 text-sm text-slate-900 placeholder-slate-400 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={sending || !input.trim()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#0D7C5D] px-4 py-2 text-sm font-semibold text-white transition hover:bg-[#0A664C] disabled:opacity-40"
                >
                  <Send className="h-4 w-4" />
                  <span className="hidden sm:inline">Ask</span>
                </button>
              </form>
            </div>
          )}

          {/* MARKETS */}
          {tab === "market" && (
            <div className="space-y-5">
              {/* Stock / Option Contract Search (INDstocks Instrument Master) */}
              <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Search Stocks & Option Contracts
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      {indstocksInfo?.cached_instruments > 0
                        ? `INDstocks CSV master (${indstocksInfo.cached_instruments.toLocaleString("en-IN")} instruments)`
                        : "Using built-in NSE master — set INDSTOCKS_ACCESS_TOKEN & sync for full CSV"}
                    </p>
                  </div>
                  <button
                    onClick={async () => {
                      const res = await api.indstocksSync();
                      if (res.error) setErrorMsg(res.error);
                      setIndstocksInfo(await api.indstocksStatus());
                    }}
                    className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  >
                    Sync Instrument CSV
                  </button>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    value={searchQuery}
                    onChange={(e) => handleInstrumentSearch(e.target.value, searchSegment)}
                    placeholder="Search RELIANCE, NIFTY 24200 CE, BANKNIFTY FUT..."
                    className="flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 placeholder-slate-400 focus:border-[#0D7C5D] focus:outline-none"
                  />
                  <select
                    value={searchSegment}
                    onChange={(e) => handleInstrumentSearch(searchQuery, e.target.value)}
                    className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800"
                  >
                    <option value="">All Segments</option>
                    <option value="equity">Equity</option>
                    <option value="fno">F&amp;O (Options / Futures)</option>
                    <option value="index">Indices</option>
                  </select>
                </div>

                {searchResults.length > 0 && (
                  <div className="mt-3 max-h-60 space-y-1 overflow-y-auto rounded-xl border border-slate-200 p-1.5">
                    {searchResults.map((item) => (
                      <div
                        key={item.ws_token + item.trading_symbol}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs hover:bg-slate-50"
                      >
                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-slate-900">{item.trading_symbol}</span>
                            <InstrumentPills
                              source={item.source}
                              instrumentType={item.instrument_type}
                              exchange={item.exchange}
                              wsToken={item.ws_token}
                            />
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            {item.name}
                            {item.lot_size > 1 ? ` · Lot ${item.lot_size}` : ""}
                            {item.expiry ? ` · Exp ${item.expiry}` : ""}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            onClick={() => {
                              addToWatchlist({
                                ws_token: item.ws_token,
                                trading_symbol: item.trading_symbol,
                                exchange: item.exchange,
                                name: item.name,
                              });
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                          >
                            <Plus className="h-3.5 w-3.5" /> Watchlist
                          </button>
                          <button
                            onClick={() => {
                              openChartTab(item.trading_symbol, item.ws_token);
                              setSearchResults([]);
                              setSearchQuery("");
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[#0D7C5D] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#0A664C]"
                          >
                            <CandlestickChart className="h-3.5 w-3.5" /> Open Chart
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Watchlist with live LTP */}
              <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">
                      Your Watchlist ({watchlist.length})
                    </h3>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        wsStatus.connected && wsStatus.source === "indstocks_ws"
                          ? "bg-[#EBF6F2] text-[#0D7C5D]"
                          : "bg-slate-100 text-slate-500"
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          wsStatus.connected ? "animate-pulse bg-emerald-500" : "bg-slate-400"
                        }`}
                      />
                      {wsStatus.source === "indstocks_ws" ? "Live WS" : "Feed Ready"}
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    Search above to add stocks or contracts
                  </span>
                </div>
                {watchlist.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400">
                    Your watchlist is empty. Search for any stock or contract above and click &quot;+ Watchlist&quot;.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-[11px] text-slate-500">
                          <th className="py-2 pr-4">Instrument</th>
                          <th className="w-28 py-2 pr-4">Exchange</th>
                          <th className="w-36 py-2 pr-6 text-right">LTP</th>
                          <th className="w-36 py-2 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {watchlist.map((w) => {
                          return (
                            <tr key={w.ws_token} className="border-b border-slate-100 hover:bg-slate-50">
                              <td className="py-3 pr-4">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-semibold text-slate-900">{w.trading_symbol}</span>
                                  <InstrumentPills exchange={w.exchange} wsToken={w.ws_token} />
                                </div>
                              </td>
                              <td className="w-28 py-3 pr-4 text-slate-500">{w.exchange}</td>
                              <td className="tabular-nums w-36 py-3 pr-6 text-right text-sm font-bold text-slate-900">
                                <LiveLtpCell wsToken={w.ws_token} />
                              </td>
                              <td className="w-36 py-3 text-right">
                                <div className="inline-flex items-center justify-end gap-2">
                                  <button
                                    onClick={() => openChartTab(w.trading_symbol, w.ws_token)}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#0D7C5D] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#0A664C]"
                                  >
                                    <CandlestickChart className="h-3.5 w-3.5" /> Chart
                                  </button>
                                  <button
                                    onClick={() => removeFromWatchlist(w.ws_token)}
                                    className="rounded-lg border border-slate-200 px-2 py-1.5 text-[11px] text-slate-400 hover:border-rose-200 hover:text-rose-600"
                                    title="Remove from watchlist"
                                  >
                                    <X className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* CHARTS (Persistent Multi-Tab Workspace + Inline Search + Live Market Depth) */}
          {tab === "charts" && (
            <div className="flex flex-1 flex-col gap-4">
              {/* Persistent Tab Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white p-2 shadow-sm">
                <div className="flex flex-wrap items-center gap-1.5">
                  {chartTabs.map((ct) => {
                    const active = ct.id === activeChartId;
                    return (
                      <div
                        key={ct.id}
                        className={`inline-flex items-center gap-2 rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                          active
                            ? "bg-[#0D7C5D] text-white shadow-sm"
                            : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                        }`}
                      >
                        <button onClick={() => setActiveChartId(ct.id)}>
                          {ct.label}
                        </button>
                        <button
                          onClick={() => closeChartTab(ct.id)}
                          title="Close chart tab"
                          className={`rounded p-0.5 transition ${
                            active ? "hover:bg-white/20" : "hover:bg-slate-300"
                          }`}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                  <button
                    onClick={() => setShowChartSearch((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-xl border border-dashed border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-[#0D7C5D] hover:text-[#0D7C5D]"
                  >
                    <Plus className="h-3.5 w-3.5" /> Add Chart
                  </button>
                </div>

                {activeChartId && chartTabs.find((t) => t.id === activeChartId) && (() => {
                  const cur = chartTabs.find((t) => t.id === activeChartId)!;
                  return (
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => updateChartTab(cur.id, { height: Math.max(360, cur.height - 120) })}
                        className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
                      >
                        Shorter
                      </button>
                      <button
                        onClick={() => updateChartTab(cur.id, { height: Math.min(1100, cur.height + 120) })}
                        className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
                      >
                        Taller
                      </button>
                      <button
                        onClick={() => updateChartTab(cur.id, { wide: !cur.wide })}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
                      >
                        <Maximize2 className="h-3 w-3" /> {cur.wide ? "Standard" : "Wide"}
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/* Inline Add-Chart Search Box (stays on Charts page) */}
              {showChartSearch && (
                <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                  <div className="flex items-center gap-2">
                    <input
                      autoFocus
                      value={chartSearchQuery}
                      onChange={(e) => handleChartSearch(e.target.value)}
                      placeholder="Search any NSE/BSE stock, option, future, or MCX commodity..."
                      className="flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 placeholder-slate-400 focus:border-[#0D7C5D] focus:outline-none"
                    />
                    <button
                      onClick={() => {
                        setShowChartSearch(false);
                        setChartSearchQuery("");
                        setChartSearchResults([]);
                      }}
                      className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-500 hover:bg-slate-50"
                    >
                      Close
                    </button>
                  </div>
                  {chartSearchResults.length > 0 && (
                    <div className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-xl border border-slate-200 p-1.5">
                      {chartSearchResults.map((item) => {
                        const optType = String(item.option_type || "").toUpperCase();
                        let displayLabel = String(item.trading_symbol || "");
                        if ((optType === "CE" || optType === "PE") && item.expiry && item.strike) {
                          const rawExp = String(item.expiry).split(" ")[0];
                          let iso = "";
                          if (rawExp.includes("/")) {
                            const parts = rawExp.split("/");
                            if (parts.length === 3 && parts[2].length === 4) {
                              iso = `${parts[2]}-${parts[0].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
                            }
                          } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawExp.slice(0, 10))) {
                            iso = rawExp.slice(0, 10);
                          }
                          if (iso) {
                            const expLbl = new Date(`${iso}T00:00:00`).toLocaleDateString("en-IN", {
                              day: "2-digit",
                              month: "short",
                            });
                            const und = displayLabel.split("-")[0].split(" ")[0];
                            const stkNum = Number(item.strike);
                            const stkLbl = Number.isFinite(stkNum)
                              ? Number.isInteger(stkNum)
                                ? String(stkNum)
                                : String(stkNum)
                              : String(item.strike);
                            displayLabel = `${und} ${expLbl} ${stkLbl} ${optType}`;
                          }
                        }
                        return (
                        <button
                          key={item.ws_token + item.trading_symbol}
                          type="button"
                          onClick={() => {
                            openChartTab(displayLabel, item.ws_token);
                            setShowChartSearch(false);
                            setChartSearchQuery("");
                            setChartSearchResults([]);
                          }}
                          className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition hover:bg-[#EBF6F2]"
                        >
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-slate-900">{displayLabel}</span>
                              <InstrumentPills
                                source={item.source}
                                instrumentType={item.instrument_type}
                                exchange={item.exchange}
                                wsToken={item.ws_token}
                              />
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-500">
                              {item.name || item.trading_symbol}
                            </div>
                          </div>
                          <CandlestickChart className="h-4 w-4 shrink-0 text-[#0D7C5D]" />
                        </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {chartTabs.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-slate-200 bg-white p-10 text-center shadow-sm">
                  <CandlestickChart className="mb-3 h-8 w-8 text-slate-300" />
                  <p className="text-sm font-semibold text-slate-800">No charts open</p>
                  <button
                    onClick={() => setShowChartSearch(true)}
                    className="mt-4 rounded-xl bg-[#0D7C5D] px-4 py-2 text-xs font-semibold text-white hover:bg-[#0A664C]"
                  >
                    + Add Chart
                  </button>
                </div>
              ) : (
                chartTabs.map((ct) => {
                  if (ct.id !== activeChartId) return null;
                  return (
                    <LiveChartCard
                      key={ct.id}
                      ct={ct}
                      darkMode={darkMode}
                      wsConnected={wsStatus.connected}
                      chartOrders={chartOrders}
                      openChartTab={openChartTab}
                      refreshChartOrders={refreshChartOrders}
                      showToast={showToast}
                      onSubscribeToken={(tok) => {
                        const ws = wsRef.current;
                        if (!tok || !ws || ws.readyState !== WebSocket.OPEN) return;
                        ws.send(JSON.stringify({ action: "subscribe", mode: "full", instruments: [tok] }));
                        ws.send(JSON.stringify({ action: "subscribe", mode: "depth", level: 5, instruments: [tok] }));
                      }}
                    />
                  );
                })
              )}
            </div>
          )}

          {/* OPTION CHAIN */}
          {tab === "options" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                {optTabs.map((u) => (
                  <div
                    key={u}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
                      optUnderlying === u
                        ? "bg-[#0D7C5D] text-white shadow-sm"
                        : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                    }`}
                  >
                    <button
                      onClick={() => {
                        setOptUnderlying(u);
                        api.optionChain(u).then(setOptChain);
                      }}
                    >
                      {u}
                    </button>
                    {optTabs.length > 1 && (
                      <button
                        onClick={() => {
                          const next = optTabs.filter((x) => x !== u);
                          setOptTabs(next);
                          if (optUnderlying === u && next[0]) {
                            setOptUnderlying(next[0]);
                            api.optionChain(next[0]).then(setOptChain);
                          }
                        }}
                        className="rounded p-0.5 hover:bg-black/10"
                        title={`Remove ${u}`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <div className="relative rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
                <input
                  value={optSearchQuery}
                  onChange={(e) => setOptSearchQuery(e.target.value)}
                  placeholder="Search valid option chain (e.g. BANKNIFTY, FINNIFTY, RELIANCE, TCS)..."
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-900 placeholder-slate-400 focus:border-[#0D7C5D] focus:outline-none"
                />
                {optSearchQuery.trim() !== "" && (() => {
                  const q = optSearchQuery.trim().toUpperCase();
                  const toneFor = (category: string) =>
                    category === "Indices"
                      ? "bg-sky-50 text-sky-700 border-sky-200/80"
                      : "bg-emerald-50 text-emerald-700 border-emerald-200/80";
                  const matches = optUnderlyings
                    .filter(
                      (u) =>
                        u.category !== "Commodities" &&
                        (u.symbol.includes(q) || u.category.toUpperCase().includes(q))
                    )
                    .sort((a, b) => {
                      const aStarts = a.symbol.startsWith(q) ? 0 : 1;
                      const bStarts = b.symbol.startsWith(q) ? 0 : 1;
                      return aStarts - bStarts || a.symbol.localeCompare(b.symbol);
                    })
                    .slice(0, 25);
                  return (
                    <div className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-xl border border-slate-200 p-1.5">
                      {matches.length === 0 ? (
                        <div className="px-3 py-2 text-xs text-slate-400">
                          No matching option chain found for &quot;{optSearchQuery.trim()}&quot;.
                        </div>
                      ) : (
                        matches.map(({ symbol: sym, category, lot_size }) => {
                          const alreadyAdded = optTabs.includes(sym);
                          return (
                            <div
                              key={sym}
                              className="flex items-center justify-start gap-3 rounded-lg px-3 py-2 text-xs hover:bg-slate-50"
                            >
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-slate-900">{sym}</span>
                                <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${toneFor(category)}`}>
                                  {category}
                                </span>
                                {lot_size && lot_size > 1 && (
                                  <span className="text-[10px] text-slate-400">Lot {lot_size}</span>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  if (!alreadyAdded) setOptTabs((prev) => [...prev, sym]);
                                  setOptUnderlying(sym);
                                  setOptSearchQuery("");
                                  setErrorMsg(null);
                                  api
                                    .optionChain(sym)
                                    .then(setOptChain)
                                    .catch((err: any) =>
                                      setErrorMsg(err?.message || `Option chain unavailable for ${sym}.`)
                                    );
                                }}
                                className="inline-flex items-center gap-1 rounded-lg bg-[#0D7C5D] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[#0A664C]"
                              >
                                <Plus className="h-3 w-3" /> {alreadyAdded ? "Open" : "Add"}
                              </button>
                            </div>
                          );
                        })
                      )}
                    </div>
                  );
                })()}
              </div>
              {optChain && (
                <LiveOptionChainMerger optChain={optChain}>
                  {(liveMergedChain) => (
                    <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                      <div className="mb-4 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <h3 className="text-sm font-semibold text-slate-900">
                            {optChain.underlying} Option Chain
                          </h3>
                          {wsStatus.connected && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[#EBF6F2] px-2 py-0.5 text-[10px] font-medium text-[#0D7C5D]">
                              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                              Hybrid WS Live
                            </span>
                          )}
                        </div>
                        <DataFreshness freshness={optChain.freshness} />
                      </div>
                      <OptionChainBody data={liveMergedChain} onOpenChart={openChartTab} />
                    </div>
                  )}
                </LiveOptionChainMerger>
              )}
            </div>
          )}

          {/* COMMODITIES (MCX: GOLD, SILVER, CRUDE OIL) */}
          {tab === "commodities" && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-2">
                  {(commodityUnderlyings.length > 0
                    ? commodityUnderlyings
                    : [
                        { symbol: "GOLD", count: 0, has_options: true, lot_size: 1 },
                        { symbol: "SILVER", count: 0, has_options: true, lot_size: 30 },
                        { symbol: "CRUDEOIL", count: 0, has_options: true, lot_size: 100 },
                      ]
                  ).map((c) => (
                    <button
                      key={c.symbol}
                      onClick={() => {
                        setCommoditySymbol(c.symbol);
                        setCommodityMonth("");
                        api.indstocksCommodities(c.symbol).then(setCommodityData);
                        if (c.has_options) {
                          api
                            .optionChain(c.symbol)
                            .then(setCommodityChain)
                            .catch(() => setCommodityChain(null));
                        } else {
                          setCommodityChain(null);
                        }
                      }}
                      title={c.count ? `${c.count} contracts · Lot ${c.lot_size}` : undefined}
                      className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
                        commoditySymbol === c.symbol
                          ? "bg-[#0D7C5D] text-white shadow-sm"
                          : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                      }`}
                    >
                      {c.symbol}
                    </button>
                  ))}
                </div>
              </div>

              {commodityData && (
                <>
                  {commodityData.is_fallback && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800">
                      Showing sample MCX contracts while live INDstocks MCX data auto-syncs in the background.
                    </div>
                  )}

                  {/* Futures */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {commodityData.underlying} Futures (MCX)
                      </h3>
                      <div className="flex items-center gap-2">
                        <select
                          value={commodityMonth}
                          onChange={(e) => {
                            const m = e.target.value;
                            setCommodityMonth(m);
                            api.indstocksCommodities(commoditySymbol, m || undefined).then(setCommodityData);
                          }}
                          className="rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 shadow-sm"
                        >
                          <option value="">All Months</option>
                          {(commodityData?.available_months || []).map((ym: string) => {
                            const [y, mo] = ym.split("-");
                            const label = new Date(Number(y), Number(mo) - 1, 1).toLocaleString("en-IN", {
                              month: "short",
                              year: "numeric",
                            });
                            return (
                              <option key={ym} value={ym}>
                                {label}
                              </option>
                            );
                          })}
                        </select>
                        <span className="rounded-full bg-[#EBF6F2] px-2.5 py-0.5 text-[11px] font-medium text-[#0D7C5D]">
                          {commodityData.futures?.length || 0} contracts
                        </span>
                      </div>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 text-[11px] text-slate-500">
                            <th className="py-2">Contract</th>
                            <th className="py-2 text-right">Chart</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(commodityData.futures || []).map((f: any) => (
                            <tr key={f.ws_token + f.trading_symbol} className="border-b border-slate-100">
                              <td className="py-2 font-semibold text-slate-900">{f.trading_symbol}</td>
                              <td className="py-2 text-right">
                                <button
                                  onClick={() => openChartTab(f.trading_symbol, f.ws_token)}
                                  className="rounded-lg bg-[#0D7C5D] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#0A664C]"
                                >
                                  Chart &amp; Depth
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Live Commodity Option Chain (OI | IV | LTP | STRIKE | LTP | IV | OI + Chart Icons) */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                    <div className="mb-3 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">
                          {commodityData.underlying} Option Chain (MCX)
                        </h3>
                        {wsStatus.connected && commodityChain?.strikes?.length > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#EBF6F2] px-2 py-0.5 text-[10px] font-medium text-[#0D7C5D]">
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                            Hybrid WS Live
                          </span>
                        )}
                      </div>
                      <DataFreshness freshness={commodityChain?.strikes?.length ? commodityChain.freshness : "unknown"} />
                    </div>
                    {commodityChain?.strikes?.length > 0 ? (
                      <LiveOptionChainMerger optChain={commodityChain}>
                        {(liveMergedChain) => (
                          <OptionChainBody data={liveMergedChain} onOpenChart={openChartTab} />
                        )}
                      </LiveOptionChainMerger>
                    ) : (
                      <div className="py-6 text-center text-xs text-slate-500">
                        No option contracts available.
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* STRATEGIES (Custom Builder + Real Backtest + Saved DB Strategies) */}
          {tab === "strategy" && <StrategyBuilder />}

          {/* ORDERS (DB-persisted Paper Orders & Live P&L) */}
          {tab === "orders" && <OrdersPanel onNotify={showToast} />}

          {/* PORTFOLIO */}
          {tab === "portfolio" && portfolioData && (
            <div className="space-y-4">
              {portfolioData.indmoney_live ? (
                <div className="rounded-2xl border border-emerald-200 bg-white p-5 shadow-sm">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">
                      INDmoney Live Portfolio (via MCP)
                    </h3>
                    <span className="rounded-full bg-[#EBF6F2] px-2.5 py-0.5 text-[11px] font-semibold text-[#0D7C5D]">
                      Live · INDmoney MCP
                    </span>
                  </div>
                  <div className="space-y-3">
                    {(portfolioData.indmoney_data?.items || []).map((item: any) => (
                      <div key={item.tool} className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
                        <div className="mb-1.5 font-mono text-[11px] font-semibold text-[#0D7C5D]">
                          {item.tool}
                        </div>
                        {item.ok ? (
                          <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-slate-700">
                            {typeof item.data === "string"
                              ? item.data
                              : JSON.stringify(item.data, null, 2)}
                          </pre>
                        ) : (
                          <div className="text-rose-700">{item.error || "Failed to fetch"}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
                  <span>
                    Showing <strong>simulated paper positions</strong> because INDmoney isn&apos;t connected in this session.
                  </span>
                  <a
                    href={`${API_BASE}/api/v1/mcp/indmoney/login`}
                    className="rounded-xl bg-[#0D7C5D] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#0A664C]"
                  >
                    Connect INDmoney
                  </a>
                </div>
              )}

              <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="mb-4 flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      {authUser?.authenticated ? `${authUser.name}'s Paper Portfolio` : "Paper Portfolio (Local DB)"}
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Balance: {formatINR(portfolioData.dbPaper?.summary?.paper_balance ?? 1000000)} · Total P&amp;L:{" "}
                      <strong className={Number(portfolioData.dbPaper?.summary?.total_pnl || 0) >= 0 ? "text-emerald-700" : "text-rose-700"}>
                        {formatINR(portfolioData.dbPaper?.summary?.total_pnl || 0)}
                      </strong>
                    </p>
                  </div>
                  <button
                    onClick={() => setTab("orders")}
                    className="rounded-xl bg-[#0D7C5D] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0A664C]"
                  >
                    Manage Orders
                  </button>
                </div>
                {(portfolioData.dbPaper?.orders || []).filter((o: any) => o.status === "executed").length === 0 ? (
                  <p className="py-6 text-center text-xs text-slate-400">
                    No open paper positions yet. Place a trade directly on any chart in the <strong>Charts</strong> tab!
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="tabular-nums w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-[11px] text-slate-500">
                          <th className="py-2">Instrument</th>
                          <th className="py-2">Side</th>
                          <th className="py-2 text-right">Qty</th>
                          <th className="py-2 text-right">Entry</th>
                          <th className="py-2 text-right">Live LTP</th>
                          <th className="py-2 text-right">Unrealized P&amp;L</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(portfolioData.dbPaper?.orders || [])
                          .filter((o: any) => o.status === "executed")
                          .map((o: any) => (
                            <tr key={o.order_id} className="border-b border-slate-100">
                              <td className="py-2 font-semibold text-slate-900">{o.trading_symbol}</td>
                              <td className={`py-2 font-semibold ${o.side === "BUY" ? "text-emerald-700" : "text-rose-700"}`}>
                                {o.side}
                              </td>
                              <td className="py-2 text-right">{o.quantity}</td>
                              <td className="py-2 text-right">{formatINR(o.entry_price)}</td>
                              <td className="py-2 text-right font-semibold">{formatINR(o.ltp)}</td>
                              <td className={`py-2 text-right font-bold ${Number(o.unrealized_pnl) >= 0 ? "text-emerald-700" : "text-rose-700"}`}>
                                {Number(o.unrealized_pnl) >= 0 ? "+" : ""}
                                {formatINR(o.unrealized_pnl)}
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ORDER DRAFTS */}
          {tab === "drafts" && (
            <div className="space-y-5">
              <form
                onSubmit={handleCreateDraft}
                className="grid grid-cols-2 gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm md:grid-cols-6"
              >
                <select
                  value={draftForm.instrument_id}
                  onChange={(e) => setDraftForm({ ...draftForm, instrument_id: e.target.value })}
                  className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800"
                >
                  <option value="NSE:EQ:RELIANCE">RELIANCE</option>
                  <option value="NSE:EQ:TCS">TCS</option>
                  <option value="NSE:EQ:INFY">INFY</option>
                  <option value="NSE:EQ:HDFCBANK">HDFCBANK</option>
                </select>
                <select
                  value={draftForm.side}
                  onChange={(e) => setDraftForm({ ...draftForm, side: e.target.value })}
                  className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800"
                >
                  <option value="BUY">BUY</option>
                  <option value="SELL">SELL</option>
                </select>
                <input
                  type="number"
                  min={1}
                  value={draftForm.quantity}
                  onChange={(e) => setDraftForm({ ...draftForm, quantity: Number(e.target.value) })}
                  className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800"
                />
                <input
                  type="text"
                  value={draftForm.price}
                  onChange={(e) => setDraftForm({ ...draftForm, price: e.target.value })}
                  placeholder="Limit price"
                  className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800"
                />
                <select
                  value={draftForm.product}
                  onChange={(e) => setDraftForm({ ...draftForm, product: e.target.value })}
                  className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800"
                >
                  <option value="CNC">CNC</option>
                  <option value="MIS">MIS</option>
                  <option value="NRML">NRML</option>
                </select>
                <button
                  type="submit"
                  className="rounded-xl bg-[#0D7C5D] px-3 py-2 text-xs font-semibold text-white hover:bg-[#0A664C]"
                >
                  Prepare Draft
                </button>
              </form>

              <div className="space-y-3">
                {drafts.length === 0 ? (
                  <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 shadow-sm">
                    No order drafts yet. Prepare one above or ask the Assistant.
                  </div>
                ) : (
                  drafts.map((d) => (
                    <div key={d.draft_id} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                      <OrderDraftBody data={d} />
                      {d.status !== "cancelled" && (
                        <button
                          onClick={async () => {
                            await api.cancelDraft(d.draft_id);
                            setDrafts(await api.listDrafts());
                          }}
                          className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100"
                        >
                          Cancel Draft
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* PREFERENCES */}
          {tab === "preferences" && prefs && (
            <div className="max-w-lg space-y-4 rounded-2xl border border-slate-200 bg-white p-6 text-sm shadow-sm">
              <h3 className="text-base font-bold text-slate-900">Your Preferences</h3>
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-500">Language</span>
                <input
                  value={prefs.preferred_language}
                  onChange={(e) => setPrefs({ ...prefs, preferred_language: e.target.value })}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-500">Response Style</span>
                <select
                  value={prefs.preferred_response_detail}
                  onChange={(e) =>
                    setPrefs({
                      ...prefs,
                      preferred_response_detail: e.target.value as TraderPreferences["preferred_response_detail"],
                    })
                  }
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900"
                >
                  <option value="concise">Concise</option>
                  <option value="standard">Balanced</option>
                  <option value="detailed">Detailed</option>
                </select>
              </label>
              <label className="flex items-center gap-2.5 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={prefs.voice_enabled}
                  onChange={(e) => setPrefs({ ...prefs, voice_enabled: e.target.checked })}
                />
                <span>Enable voice input</span>
              </label>
              <div className="flex items-center gap-3 pt-2">
                <button
                  onClick={handleSavePrefs}
                  className="rounded-xl bg-[#0D7C5D] px-5 py-2 text-xs font-semibold text-white hover:bg-[#0A664C]"
                >
                  Save Changes
                </button>
                {prefsSaved && <span className="text-xs font-medium text-emerald-700">Saved!</span>}
              </div>
            </div>
          )}

          {/* CONNECTIONS */}
          {tab === "ops" && opsData && (
            <div className="space-y-5">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 text-xs shadow-sm">
                  <h3 className="text-sm font-semibold text-slate-900">INDmoney MCP Connection</h3>
                  <p className="text-slate-500">
                    Connect your INDmoney account via official read-only OAuth to query real holdings and market data.
                  </p>
                  <div className="flex items-center gap-2">
                    <span
                      className={`h-2.5 w-2.5 rounded-full ${
                        indmoneyStatus?.oauth?.connected ? "bg-emerald-500" : "bg-amber-400"
                      }`}
                    />
                    <span className="font-semibold text-slate-900">
                      {indmoneyStatus?.oauth?.connected ? "Connected (Read-Only)" : "Not connected yet"}
                    </span>
                  </div>
                  {indmoneyStatus?.oauth?.connected ? (
                    <button
                      onClick={async () => {
                        await api.indmoneyLogout();
                        setIndmoneyStatus(await api.indmoneyStatus());
                      }}
                      className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2 font-semibold text-rose-700 hover:bg-rose-100"
                    >
                      Disconnect INDmoney
                    </button>
                  ) : (
                    <a
                      href={`${API_BASE}/api/v1/mcp/indmoney/login`}
                      className="inline-block rounded-xl bg-[#0D7C5D] px-4 py-2 font-semibold text-white transition hover:bg-[#0A664C]"
                    >
                      Connect INDmoney
                    </a>
                  )}
                </div>

                <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 text-xs shadow-sm">
                  <h3 className="text-sm font-semibold text-slate-900">INDstocks Access Token &amp; TOTP Login</h3>
                  <p className="text-slate-500">
                    Paste your daily Access Token directly, <strong>or</strong> generate one using Client ID, MPIN &amp; 6-digit TOTP (valid until 07:00 IST, kept in memory only).
                  </p>

                  {/* Direct Access Token Override */}
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      setTotpMsg(null);
                      setErrorMsg(null);
                      try {
                        const res = await api.indstocksSetToken(
                          manualAccessToken,
                          totpClientId || undefined,
                          totpMpin || undefined
                        );
                        setManualAccessToken("");
                        setTotpMsg(res.message || "Access token applied!");
                        showToast("Access token updated — reconnecting live feed...", "buy");
                        setIndstocksInfo(await api.indstocksStatus());
                        setWsEnabled(false);
                        setTimeout(() => setWsEnabled(true), 250);
                      } catch (err: any) {
                        const msg = err?.message || "Failed to apply access token.";
                        setErrorMsg(msg);
                        showToast(msg, "sell");
                      }
                    }}
                    className="space-y-2 border-b border-slate-100 pb-3"
                  >
                    <input
                      type="password"
                      value={manualAccessToken}
                      onChange={(e) => setManualAccessToken(e.target.value)}
                      placeholder="Paste INDstocks Access Token"
                      required
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900"
                    />
                    <button
                      type="submit"
                      className="rounded-xl bg-[#0D7C5D] px-4 py-1.5 font-semibold text-white hover:bg-[#0A664C]"
                    >
                      Apply Access Token
                    </button>
                  </form>

                  {/* Client ID + MPIN + TOTP Generator */}
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      setTotpMsg(null);
                      setErrorMsg(null);
                      try {
                        const res = await api.indstocksGenerateTotp(
                          totpCode,
                          totpMpin || undefined,
                          totpClientId || undefined
                        );
                        setTotpMpin("");
                        setTotpCode("");
                        setTotpMsg(res.note || "Token generated and activated!");
                        showToast("Daily token generated — reconnecting live feed...", "buy");
                        setIndstocksInfo(await api.indstocksStatus());
                        setWsEnabled(false);
                        setTimeout(() => setWsEnabled(true), 250);
                      } catch (err: any) {
                        const msg = err?.message || "Failed to generate token — check Client ID, MPIN, and TOTP.";
                        setErrorMsg(msg);
                        showToast(msg, "sell");
                      }
                    }}
                    className="space-y-2.5"
                  >
                    <input
                      value={totpClientId}
                      onChange={(e) => setTotpClientId(e.target.value)}
                      placeholder="Client ID (x-api-key)"
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="password"
                        value={totpMpin}
                        onChange={(e) => setTotpMpin(e.target.value)}
                        placeholder="MPIN"
                        required={!indstocksInfo?.mpin_configured}
                        className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900"
                      />
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={totpCode}
                        onChange={(e) => setTotpCode(e.target.value)}
                        placeholder="6-digit TOTP"
                        required
                        className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="submit"
                        className="rounded-xl border border-[#0D7C5D] bg-[#EBF6F2] px-4 py-2 font-semibold text-[#0D7C5D] hover:bg-emerald-100"
                      >
                        Generate Daily Token (TOTP)
                      </button>
                      <span className="rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[10px] font-semibold text-rose-700">
                        Only works on localhost
                      </span>
                    </div>
                    {totpMsg && (
                      <div className="text-[11px] font-medium text-emerald-700">{totpMsg}</div>
                    )}
                  </form>
                </div>

                <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 text-xs shadow-sm">
                  <h3 className="text-sm font-semibold text-slate-900">Market Data Resilience</h3>
                  <div>
                    Primary feed:{" "}
                    <strong className={opsData.market_data.primary_available ? "text-emerald-700" : "text-amber-700"}>
                      {opsData.market_data.primary_available ? "Healthy" : "Using stale fallback"}
                    </strong>
                  </div>
                  <div className="text-slate-500">
                    Cache hits / misses: {opsData.market_data.cache_hits} / {opsData.market_data.cache_misses}
                  </div>
                  <button
                    onClick={() => handleToggleOutage(opsData.market_data.primary_available)}
                    className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 font-semibold text-amber-800 hover:bg-amber-100"
                  >
                    {opsData.market_data.primary_available ? "Simulate Primary Outage" : "Restore Primary Feed"}
                  </button>
                </div>
              </div>

              <div className="rounded-2xl border border-slate-200 bg-white p-5 text-xs shadow-sm">
                <h3 className="mb-3 text-sm font-semibold text-slate-900">
                  Available Tools ({opsData.mcp_tools?.length || 0})
                </h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
                  {(opsData.mcp_tools || []).map((t: any) => (
                    <div key={t.name} className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
                      <div className="font-mono text-[11px] font-medium text-[#0D7C5D]">{t.name}</div>
                      <div className="mt-0.5 text-[10px] capitalize text-slate-500">{t.category.replace(/_/g, " ")}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </main>
      <AuthModal
        open={showAuthModal}
        onClose={() => setShowAuthModal(false)}
        onSuccess={(u) => setAuthUser({ ...u, authenticated: true })}
      />

      {/* Sign Out Confirmation Modal */}
      {showSignOutModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm"
          onClick={() => setShowSignOutModal(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="signout-title"
            onClick={(e) => e.stopPropagation()}
            className={`w-full max-w-sm rounded-2xl border p-5 shadow-xl ${
              darkMode
                ? "border-slate-700 bg-slate-900 text-slate-100"
                : "border-slate-200 bg-white text-slate-900"
            }`}
          >
            <h3 id="signout-title" className="text-sm font-bold">
              Do you want to sign out?
            </h3>
            <p className={`mt-1 text-xs ${darkMode ? "text-slate-400" : "text-slate-500"}`}>
              You will be signed out of {authUser?.email || "your account"}.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSignOutModal(false)}
                className={`rounded-xl border px-3.5 py-1.5 text-xs font-semibold transition ${
                  darkMode
                    ? "border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
                    : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthToken(null);
                  setAuthUser(null);
                  setShowSignOutModal(false);
                }}
                className="rounded-xl bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-700"
              >
                Sign out
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global Order Toast Notification */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-2.5 rounded-xl border px-4 py-3 text-xs font-semibold shadow-lg transition ${
            toast.tone === "buy"
              ? "border-emerald-200 bg-[#0D7C5D] text-white"
              : toast.tone === "sell"
              ? "border-rose-200 bg-rose-600 text-white"
              : "border-slate-300 bg-slate-900 text-white"
          }`}
        >
          <span>{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="rounded p-0.5 opacity-80 hover:opacity-100"
            aria-label="Dismiss notification"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
