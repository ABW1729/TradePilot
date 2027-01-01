"use client";

import React from "react";
import { AlertTriangle, CandlestickChart, ExternalLink, ShieldAlert } from "lucide-react";
import { StructuredCard } from "@/lib/api";
import { DataFreshness, SourceBadge, formatINR } from "@/components/common/Badges";

export function StructuredCardRenderer({ card }: { card: StructuredCard }) {
  const { type, data, source, as_of, freshness, classification, warnings } = card;
  const isCollapsible = type === "option_chain_card";
  const [expanded, setExpanded] = React.useState(!isCollapsible);

  return (
    <div className="mt-3 rounded-2xl border border-slate-200 bg-[#FAFBFD] p-4">
      <div
        className={`flex flex-wrap items-center justify-between gap-2 ${
          expanded ? "mb-3 border-b border-slate-200/80 pb-2.5" : ""
        }`}
      >
        <div>
          <h4 className="text-sm font-semibold text-slate-900">
            {card.title || type.replace(/_/g, " ").toUpperCase()}
          </h4>
          <SourceBadge source={source} asOf={as_of} classification={classification} />
        </div>
        <div className="flex items-center gap-2">
          <DataFreshness freshness={freshness} />
          {isCollapsible && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-[#0D7C5D] hover:bg-[#EBF6F2]"
            >
              {expanded
                ? "Hide chain"
                : `Show chain (${(data?.strikes || []).length} strikes)`}
            </button>
          )}
        </div>
      </div>

      {!expanded ? null : (
        <>
          {warnings && warnings.length > 0 && (
            <div className="mb-3 space-y-1.5">
              {warnings.map((w, idx) => (
                <div
                  key={idx}
                  className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {type === "quote_card" && <QuoteCardBody data={data} />}
          {type === "market_depth_card" && <MarketDepthBody data={data} />}
          {type === "option_chain_card" && <OptionChainBody data={data} />}
          {type === "strategy_comparison_card" && <StrategyComparisonBody data={data} />}
          {type === "portfolio_summary_card" && <PortfolioSummaryBody data={data} />}
          {type === "order_draft_card" && <OrderDraftBody data={data} />}
          {type === "research_summary_card" && <ResearchSummaryBody data={data} />}
        </>
      )}
    </div>
  );
}

export function QuoteCardBody({ data }: { data: any }) {
  const chg = Number(data.change_pct || 0);
  const pos = chg >= 0;
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <div className="col-span-2">
        <div className="text-xs font-medium text-slate-500">
          {data.trading_symbol} · {data.exchange}
        </div>
        <div className="mt-1 flex items-baseline gap-2.5">
          <span className="tabular-nums text-2xl font-bold tracking-tight text-slate-900">
            {formatINR(data.ltp)}
          </span>
          <span
            className={`tabular-nums rounded-full px-2 py-0.5 text-xs font-semibold ${
              pos ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"
            }`}
          >
            {pos ? "+" : ""}
            {data.change} ({pos ? "+" : ""}
            {data.change_pct}%)
          </span>
        </div>
      </div>
      <Stat label="Bid / Ask" value={`${data.bid} / ${data.ask}`} />
      <Stat label="Volume" value={Number(data.volume || 0).toLocaleString("en-IN")} />
      <Stat label="Open" value={formatINR(data.open)} />
      <Stat label="High" value={formatINR(data.high)} />
      <Stat label="Low" value={formatINR(data.low)} />
      <Stat label="Prev Close" value={formatINR(data.close)} />
    </div>
  );
}

export function MarketDepthBody({ data }: { data: any }) {
  const bids = data.bids || [];
  const asks = data.asks || [];
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      <div>
        <div className="mb-1.5 flex justify-between text-xs font-semibold text-emerald-700">
          <span>Bids ({Number(data.total_buy_qty || 0).toLocaleString("en-IN")})</span>
          <span className="text-slate-500">Orders / Qty</span>
        </div>
        <div className="space-y-1">
          {bids.map((b: any, i: number) => (
            <div
              key={i}
              className="tabular-nums flex justify-between rounded-lg bg-emerald-50 px-3 py-1.5 font-mono text-xs"
            >
              <span className="font-medium text-emerald-800">{formatINR(b.price)}</span>
              <span className="text-slate-600">
                {b.orders} / {b.quantity}
              </span>
            </div>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-1.5 flex justify-between text-xs font-semibold text-rose-700">
          <span>Asks ({Number(data.total_sell_qty || 0).toLocaleString("en-IN")})</span>
          <span className="text-slate-500">Qty / Orders</span>
        </div>
        <div className="space-y-1">
          {asks.map((a: any, i: number) => (
            <div
              key={i}
              className="tabular-nums flex justify-between rounded-lg bg-rose-50 px-3 py-1.5 font-mono text-xs"
            >
              <span className="font-medium text-rose-800">{formatINR(a.price)}</span>
              <span className="text-slate-600">
                {a.quantity} / {a.orders}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function OptionChainBody({
  data,
  onOpenChart,
}: {
  data: any;
  onOpenChart?: (label: string, wsToken: string) => void;
}) {
  const strikes = data.strikes || [];
  const spotNum = Number(data.spot_price || 0);
  let atmStrike: number | null = null;
  if (strikes.length > 0 && spotNum > 0) {
    let bestDist = Infinity;
    for (const row of strikes) {
      const s = Number(row.strike);
      const d = Math.abs(s - spotNum);
      if (d < bestDist) {
        bestDist = d;
        atmStrike = s;
      }
    }
  }
  return (
    <div className="overflow-x-auto">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
        <div>
          Spot: <strong className="tabular-nums text-slate-900">{formatINR(data.spot_price)}</strong> · Expiry:{" "}
          <strong className="text-slate-900">{data.expiry}</strong>
        </div>
        <div className="flex items-center gap-2 text-[10px]">
          <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700">ITM</span>
          <span className="rounded bg-amber-50 px-1.5 py-0.5 font-semibold text-amber-700">ATM</span>
          <span className="rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-500">OTM</span>
        </div>
      </div>
      <table className="tabular-nums w-full min-w-[680px] border-collapse text-right font-mono text-xs">
        <thead>
          <tr className="border-b border-slate-200 text-[11px] text-slate-500">
            {onOpenChart && <th className="py-2 pr-2 text-center font-medium text-emerald-700">CE</th>}
            <th className="py-2 pr-2 font-medium">CE OI</th>
            <th className="py-2 pr-2 font-medium">CE IV</th>
            <th className="py-2 pr-2 font-semibold text-emerald-700">CE LTP</th>
            <th className="py-2 pr-2 text-center font-medium">Status</th>
            <th className="bg-slate-100 px-3 py-2 text-center font-semibold text-slate-900">STRIKE</th>
            <th className="py-2 pl-2 text-center font-medium">Status</th>
            <th className="py-2 pl-2 text-left font-semibold text-rose-700">PE LTP</th>
            <th className="py-2 pl-2 text-left font-medium">PE IV</th>
            <th className="py-2 pl-2 text-left font-medium">PE OI</th>
            {onOpenChart && <th className="py-2 pl-2 text-center font-medium text-rose-700">PE</th>}
          </tr>
        </thead>
        <tbody>
          {strikes.map((row: any) => {
            const sNum = Number(row.strike);
            const isAtm = atmStrike !== null && sNum === atmStrike;
            const ceTag = isAtm ? "ATM" : spotNum > 0 && sNum < spotNum ? "ITM" : "OTM";
            const peTag = isAtm ? "ATM" : spotNum > 0 && sNum > spotNum ? "ITM" : "OTM";
            const ceBadgeCls =
              ceTag === "ATM"
                ? "bg-amber-50 text-amber-700"
                : ceTag === "ITM"
                ? "bg-emerald-50 text-emerald-700"
                : "bg-slate-100 text-slate-500";
            const peBadgeCls =
              peTag === "ATM"
                ? "bg-amber-50 text-amber-700"
                : peTag === "ITM"
                ? "bg-rose-50 text-rose-700"
                : "bg-slate-100 text-slate-500";
            return (
            <tr
              key={row.strike}
              className={`border-b border-slate-100 hover:bg-slate-50 ${isAtm ? "bg-amber-50/40" : ""}`}
            >
              {onOpenChart && (
                <td className="py-1.5 pr-2 text-center">
                  {row.ce?.instrument_id ? (
                    <button
                      type="button"
                      onClick={() => {
                        const expLbl = data.expiry
                          ? new Date(`${data.expiry}T00:00:00`).toLocaleDateString("en-IN", {
                              day: "2-digit",
                              month: "short",
                            })
                          : "";
                        const lbl = expLbl
                          ? `${data.underlying} ${expLbl} ${row.strike} CE`
                          : `${data.underlying} ${row.strike} CE`;
                        onOpenChart(lbl, row.ce.instrument_id);
                      }}
                      title={`Open ${data.underlying} ${row.strike} CE chart`}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                    >
                      <CandlestickChart className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    "—"
                  )}
                </td>
              )}
              <td className="py-1.5 pr-2 text-slate-500">{row.ce?.oi?.toLocaleString("en-IN") ?? "—"}</td>
              <td className="py-1.5 pr-2 text-slate-500">{row.ce?.iv ? `${(row.ce.iv * 100).toFixed(1)}%` : "—"}</td>
              <td className="py-1.5 pr-2 font-medium text-emerald-700">{row.ce?.ltp ?? "—"}</td>
              <td className="py-1.5 pr-2 text-center">
                <span className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${ceBadgeCls}`}>
                  {ceTag}
                </span>
              </td>
              <td className="bg-slate-100/80 px-3 py-1.5 text-center font-semibold text-slate-900">
                {row.strike}
              </td>
              <td className="py-1.5 pl-2 text-center">
                <span className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${peBadgeCls}`}>
                  {peTag}
                </span>
              </td>
              <td className="py-1.5 pl-2 text-left font-medium text-rose-700">{row.pe?.ltp ?? "—"}</td>
              <td className="py-1.5 pl-2 text-left text-slate-500">{row.pe?.iv ? `${(row.pe.iv * 100).toFixed(1)}%` : "—"}</td>
              <td className="py-1.5 pl-2 text-left text-slate-500">{row.pe?.oi?.toLocaleString("en-IN") ?? "—"}</td>
              {onOpenChart && (
                <td className="py-1.5 pl-2 text-center">
                  {row.pe?.instrument_id ? (
                    <button
                      type="button"
                      onClick={() => {
                        const expLbl = data.expiry
                          ? new Date(`${data.expiry}T00:00:00`).toLocaleDateString("en-IN", {
                              day: "2-digit",
                              month: "short",
                            })
                          : "";
                        const lbl = expLbl
                          ? `${data.underlying} ${expLbl} ${row.strike} PE`
                          : `${data.underlying} ${row.strike} PE`;
                        onOpenChart(lbl, row.pe.instrument_id);
                      }}
                      title={`Open ${data.underlying} ${row.strike} PE chart`}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-rose-50 text-rose-700 hover:bg-rose-100"
                    >
                      <CandlestickChart className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    "—"
                  )}
                </td>
              )}
            </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function StrategyComparisonBody({ data }: { data: any }) {
  const strategies = data.strategies || [];
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {strategies.map((s: any) => (
          <div key={s.strategy_id} className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
            <div className="text-sm font-semibold text-slate-900">{s.name}</div>
            <div className="mt-2.5 grid grid-cols-2 gap-2 text-xs">
              <Stat label="Net Premium" value={`${s.net_debit_credit} ${formatINR(Math.abs(Number(s.net_premium)))}`} />
              <Stat label="Breakeven" value={(s.breakevens || []).map((b: any) => `₹${b}`).join(", ") || "—"} />
              <Stat label="Max Profit" value={s.max_profit_unlimited ? "Unlimited" : formatINR(s.max_profit)} />
              <Stat label="Max Loss" value={s.max_loss_unlimited ? "Unlimited" : formatINR(s.max_loss)} />
              <Stat label="Net Delta" value={String(s.greeks?.delta ?? "—")} />
              <Stat label="Est. Margin" value={formatINR(s.estimated_margin)} />
            </div>
            <div className="mt-3">
              <div className="mb-1.5 flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-slate-400">
                <span>Interactive Expiry Payoff Curve</span>
                <span className="text-[#0D7C5D]">Hover or drag slider</span>
              </div>
              <InteractivePayoffChart points={s.payoff_curve || []} spotPrice={s.spot_price} />
            </div>
          </div>
        ))}
      </div>
      <div className="text-[11px] text-slate-500">
        {strategies[0]?.margin_note || "Payoffs are deterministic at expiration; Greeks & margin are theoretical estimates."}
      </div>
    </div>
  );
}

function InteractivePayoffChart({
  points,
  spotPrice,
}: {
  points: { underlying_price: string | number; pnl: string | number }[];
  spotPrice?: string | number;
}) {
  const [hoverIdx, setHoverIdx] = React.useState<number | null>(null);
  if (!points.length) return null;

  const prices = points.map((p) => Number(p.underlying_price));
  const vals = points.map((p) => Number(p.pnl));
  const minP = prices[0];
  const maxP = prices[prices.length - 1];
  const minY = Math.min(...vals, -1);
  const maxY = Math.max(...vals, 1);

  const w = 380;
  const h = 136;
  const padX = 14;
  const padY = 14;
  const scaleX = (i: number) => padX + (i / Math.max(points.length - 1, 1)) * (w - 2 * padX);
  const scaleY = (v: number) => h - padY - ((v - minY) / Math.max(maxY - minY, 1)) * (h - 2 * padY);
  const zeroY = scaleY(0);

  const linePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${scaleX(i).toFixed(1)},${scaleY(Number(p.pnl)).toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${scaleX(points.length - 1).toFixed(1)},${zeroY.toFixed(1)} L${scaleX(0).toFixed(1)},${zeroY.toFixed(1)} Z`;

  // Default selected index closest to spot price
  const spotNum = spotPrice !== undefined ? Number(spotPrice) : (minP + maxP) / 2;
  let defaultIdx = 0;
  let bestDist = Infinity;
  prices.forEach((pr, i) => {
    const d = Math.abs(pr - spotNum);
    if (d < bestDist) {
      bestDist = d;
      defaultIdx = i;
    }
  });
  const activeIdx = hoverIdx !== null ? hoverIdx : defaultIdx;
  const activeP = prices[activeIdx];
  const activeV = vals[activeIdx];
  const activeX = scaleX(activeIdx);
  const activeY = scaleY(activeV);
  const isProfit = activeV >= 0;

  const handlePointer = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / Math.max(rect.width, 1);
    const svgX = relX * w;
    const norm = Math.max(0, Math.min(1, (svgX - padX) / Math.max(w - 2 * padX, 1)));
    setHoverIdx(Math.round(norm * (points.length - 1)));
  };

  return (
    <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-2.5">
      <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className="text-slate-600">
          At Expiry Price: <strong className="text-slate-900">{formatINR(activeP)}</strong>
        </span>
        <span
          className={`rounded-full px-2 py-0.5 font-semibold ${
            isProfit ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"
          }`}
        >
          P&amp;L: {isProfit ? "+" : ""}
          {formatINR(activeV)}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="h-36 w-full cursor-crosshair select-none rounded-lg bg-white"
        onMouseMove={handlePointer}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id="tpPayoffGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0D7C5D" stopOpacity="0.28" />
            <stop offset="50%" stopColor="#0D7C5D" stopOpacity="0.06" />
            <stop offset="100%" stopColor="#DC2626" stopOpacity="0.22" />
          </linearGradient>
        </defs>
        <path d={areaPath} fill="url(#tpPayoffGrad)" />
        <line x1={padX} y1={zeroY} x2={w - padX} y2={zeroY} stroke="#94A3B8" strokeDasharray="3 3" strokeWidth="1" />
        <path d={linePath} fill="none" stroke="#0D7C5D" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        <line x1={activeX} y1={padY} x2={activeX} y2={h - padY} stroke="#64748B" strokeDasharray="2 2" strokeWidth="1" />
        <circle
          cx={activeX}
          cy={activeY}
          r={4.5}
          fill={isProfit ? "#0D7C5D" : "#DC2626"}
          stroke="#ffffff"
          strokeWidth="2"
        />
      </svg>

      <div className="space-y-1">
        <input
          type="range"
          min={0}
          max={points.length - 1}
          value={activeIdx}
          onChange={(e) => setHoverIdx(Number(e.target.value))}
          className="w-full accent-[#0D7C5D]"
        />
        <div className="tabular-nums flex justify-between text-[10px] text-slate-400">
          <span>{formatINR(minP)}</span>
          <span>Spot ~{formatINR(spotNum)}</span>
          <span>{formatINR(maxP)}</span>
        </div>
      </div>
    </div>
  );
}

export function PortfolioSummaryBody({ data }: { data: any }) {
  const exp = data.exposure || {};
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Equity Value" value={formatINR(data.total_equity_value)} />
        <Stat label="Unrealized P&L" value={formatINR(data.total_unrealized_pnl)} />
        <Stat label="Gross Exposure" value={formatINR(exp.gross_exposure)} />
        <Stat label="Net Delta" value={String(exp.net_greeks?.delta ?? "—")} />
      </div>
      <div className="overflow-x-auto">
        <table className="tabular-nums w-full text-left font-mono text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-[11px] text-slate-500">
              <th className="py-1.5">Instrument</th>
              <th className="py-1.5">Product</th>
              <th className="py-1.5 text-right">Qty</th>
              <th className="py-1.5 text-right">Avg</th>
              <th className="py-1.5 text-right">LTP</th>
              <th className="py-1.5 text-right">P&L</th>
            </tr>
          </thead>
          <tbody>
            {(data.positions || []).map((p: any) => (
              <tr key={p.instrument_id} className="border-b border-slate-100">
                <td className="py-2 font-sans font-medium text-slate-800">{p.trading_symbol}</td>
                <td className="py-2 text-slate-500">{p.product}</td>
                <td className="py-2 text-right">{p.quantity}</td>
                <td className="py-2 text-right">{formatINR(p.average_price)}</td>
                <td className="py-2 text-right">{formatINR(p.ltp)}</td>
                <td className={`py-2 text-right font-semibold ${Number(p.unrealized_pnl) >= 0 ? "text-emerald-700" : "text-rose-700"}`}>
                  {formatINR(p.unrealized_pnl)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function OrderDraftBody({ data }: { data: any }) {
  const val = data.validation || {};
  const statusColor =
    data.status === "rejected"
      ? "bg-rose-50 text-rose-700 border-rose-200"
      : data.status === "cancelled"
      ? "bg-slate-100 text-slate-600 border-slate-200"
      : "bg-[#EBF6F2] text-[#0D7C5D] border-emerald-200";
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-semibold text-slate-900">
          {data.side} {data.quantity} × {data.trading_symbol} ({data.order_type}
          {data.price ? ` @ ${formatINR(data.price)}` : ""})
        </div>
        <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize ${statusColor}`}>
          {data.status?.replace(/_/g, " ")}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <Stat label="Draft ID" value={data.draft_id} />
        <Stat label="Product" value={data.product} />
        <Stat label="Est. Notional" value={formatINR(val.estimated_notional)} />
        <Stat label="Est. Margin" value={formatINR(val.estimated_margin)} />
      </div>
      {(val.issues || []).length > 0 && (
        <div className="space-y-1.5">
          {val.issues.map((issue: any, idx: number) => (
            <div
              key={idx}
              className={`rounded-lg border px-3 py-1.5 text-xs ${
                issue.severity === "error"
                  ? "border-rose-200 bg-rose-50 text-rose-800"
                  : issue.severity === "warning"
                  ? "border-amber-200 bg-amber-50 text-amber-800"
                  : "border-slate-200 bg-slate-50 text-slate-600"
              }`}
            >
              <strong className="capitalize">{issue.severity}:</strong> {issue.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ResearchSummaryBody({ data }: { data: any }) {
  return (
    <div className="space-y-3 text-xs">
      <p className="text-slate-700">{data.summary}</p>
      <div className="space-y-2">
        {(data.sources || []).map((s: any) => (
          <div key={s.source_id} className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="font-semibold text-slate-900">{s.title}</div>
              {s.injection_flagged && (
                <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-medium text-rose-700">
                  <ShieldAlert className="h-3 w-3" /> Safe Filtered
                </span>
              )}
            </div>
            <p className="mt-1 text-slate-600">{s.summary}</p>
            <div className="mt-1.5 flex items-center gap-2 text-[11px] text-slate-400">
              <span>{s.publisher}</span>
              <span>·</span>
              <span>{new Date(s.published_at).toLocaleString()}</span>
              {s.url && (
                <a href={s.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 font-medium text-[#0D7C5D]">
                  Source <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-slate-100 bg-white px-3 py-2">
      <div className="text-[10px] font-medium uppercase tracking-wider text-slate-400">{label}</div>
      <div className="tabular-nums mt-0.5 truncate font-mono text-xs font-semibold text-slate-900">{value}</div>
    </div>
  );
}
