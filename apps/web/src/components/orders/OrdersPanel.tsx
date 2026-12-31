"use client";

import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { getLiveTick, useLiveTickVersion } from "@/lib/liveMarketStore";
import { formatINR } from "@/components/common/Badges";

export function OrdersPanel({
  onNotify,
}: {
  onNotify?: (message: string, tone?: "buy" | "sell" | "info") => void;
}) {
  const [filter, setFilter] = useState<"all" | "executed" | "awaiting" | "cancelled" | "closed">("all");
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  // Re-compute live P&L from the singleton WS tick store without polling REST every 5s
  useLiveTickVersion();

  const load = async () => {
    setLoading(true);
    try {
      setData(await api.listPaperOrders());
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const orders: any[] = data?.orders || [];
  const summary = data?.summary || {};
  const visible = filter === "all" ? orders : orders.filter((o) => o.status === filter);
  const liveCalc = (o: any) => {
    const tick = getLiveTick(String(o.instrument_id || ""));
    const liveLtp =
      o.status === "executed" && tick?.ltp !== undefined && tick?.ltp !== null
        ? Number(tick.ltp)
        : Number(o.ltp ?? o.entry_price ?? 0);
    const entry = Number(o.entry_price ?? 0);
    const qty = Number(o.quantity ?? 0);
    const sign = o.side === "BUY" ? 1 : -1;
    const pnl =
      o.status === "closed"
        ? Number(o.realized_pnl || 0)
        : o.status === "executed"
        ? (liveLtp - entry) * qty * sign
        : 0;
    return { liveLtp, pnl };
  };
  const liveUnrealized = orders
    .filter((o) => o.status === "executed")
    .reduce((sum, o) => sum + liveCalc(o).pnl, 0);
  const totalRealized = Number(summary.total_realized_pnl || 0);
  const totalPnl = liveUnrealized + totalRealized;

  return (
    <div className="space-y-4">
      {/* Live P&L Summary */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Paper Balance</div>
          <div className="tabular-nums mt-1 text-lg font-bold text-slate-900">
            {formatINR(summary.paper_balance ?? 1000000)}
          </div>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Unrealized P&amp;L</div>
          <div className={`tabular-nums mt-1 text-lg font-bold ${liveUnrealized >= 0 ? "text-emerald-700" : "text-rose-700"}`}>
            {formatINR(liveUnrealized)}
          </div>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Realized P&amp;L</div>
          <div className={`tabular-nums mt-1 text-lg font-bold ${Number(summary.total_realized_pnl || 0) >= 0 ? "text-emerald-700" : "text-rose-700"}`}>
            {formatINR(summary.total_realized_pnl || 0)}
          </div>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Total P&amp;L</div>
          <div className={`tabular-nums mt-1 text-lg font-bold ${totalPnl >= 0 ? "text-emerald-700" : "text-rose-700"}`}>
            {totalPnl >= 0 ? "+" : ""}
            {formatINR(totalPnl)}
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              { id: "all", label: `All (${orders.length})` },
              { id: "executed", label: `Executed (${summary.executed_count || 0})` },
              { id: "awaiting", label: `Awaiting (${summary.awaiting_count || 0})` },
              { id: "cancelled", label: `Cancelled (${summary.cancelled_count || 0})` },
              { id: "closed", label: `Closed (${summary.closed_count || 0})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              onClick={() => setFilter(f.id)}
              className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
                filter === f.id
                  ? "bg-[#0D7C5D] text-white"
                  : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <button
          onClick={load}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh Live P&amp;L
        </button>
      </div>

      {/* Table */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        {visible.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            No {filter === "all" ? "" : filter} orders yet. Place a paper trade directly on any chart in the <strong>Charts</strong> tab!
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="tabular-nums w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-[11px] text-slate-500">
                  <th className="py-2 pr-3">Instrument</th>
                  <th className="py-2 pr-3">Side</th>
                  <th className="py-2 pr-3 text-right">Qty</th>
                  <th className="py-2 pr-3 text-right">Entry</th>
                  <th className="py-2 pr-3 text-right">Live LTP</th>
                  <th className="py-2 pr-3 text-right">Target / SL</th>
                  <th className="py-2 pr-3 text-right">P&amp;L</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((o) => {
                  const { liveLtp, pnl } = liveCalc(o);
                  const statusStyle =
                    o.status === "executed"
                      ? "bg-[#EBF6F2] text-[#0D7C5D]"
                      : o.status === "awaiting"
                      ? "bg-amber-50 text-amber-700"
                      : o.status === "cancelled"
                      ? "bg-slate-100 text-slate-500"
                      : "bg-sky-50 text-sky-700";
                  return (
                    <tr key={o.order_id} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold text-slate-900">{o.trading_symbol}</div>
                        <div className="text-[10px] text-slate-400">{o.order_type}</div>
                      </td>
                      <td className={`py-2.5 pr-3 font-semibold ${o.side === "BUY" ? "text-emerald-700" : "text-rose-700"}`}>
                        {o.side}
                      </td>
                      <td className="py-2.5 pr-3 text-right">{o.quantity}</td>
                      <td className="py-2.5 pr-3 text-right">{formatINR(o.entry_price)}</td>
                      <td className="py-2.5 pr-3 text-right font-semibold text-slate-900">
                        {formatINR(liveLtp)}
                      </td>
                      <td className="py-2.5 pr-3 text-right text-[11px] text-slate-500">
                        <span className="text-emerald-700">{o.target_price ? `₹${o.target_price}` : "—"}</span>
                        {" / "}
                        <span className="text-rose-700">{o.stop_loss_price ? `₹${o.stop_loss_price}` : "—"}</span>
                      </td>
                      <td className={`py-2.5 pr-3 text-right font-bold ${Number(pnl) >= 0 ? "text-emerald-700" : "text-rose-700"}`}>
                        {o.status === "cancelled" || o.status === "awaiting" ? "—" : `${Number(pnl) >= 0 ? "+" : ""}${formatINR(pnl)}`}
                      </td>
                      <td className="py-2.5 pr-3">
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${statusStyle}`}>
                          {o.status}
                        </span>
                      </td>
                      <td className="py-2.5 text-right">
                        {(o.status === "awaiting" || o.status === "executed") && (
                          <button
                            onClick={async () => {
                              const wasExecuted = o.status === "executed";
                              const res = await api.cancelPaperOrder(o.order_id);
                              if (wasExecuted) {
                                const exitP = res?.exit_price ?? o.ltp ?? o.entry_price;
                                onNotify?.(`Sold ${o.quantity} ${o.trading_symbol} at ₹${exitP}`, "sell");
                              } else {
                                onNotify?.("Order cancelled", "info");
                              }
                              load();
                            }}
                            className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
                          >
                            {o.status === "executed" ? "Sell" : "Cancel"}
                          </button>
                        )}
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
  );
}
