"use client";

import React from "react";
import { AlertTriangle, CheckCircle2, Clock, ShieldCheck } from "lucide-react";

export function DataFreshness({ freshness }: { freshness?: string }) {
  const f = (freshness || "unknown").toLowerCase();
  const styles: Record<string, string> = {
    live: "bg-emerald-50 text-emerald-700 border-emerald-200",
    delayed: "bg-amber-50 text-amber-700 border-amber-200",
    stale: "bg-rose-50 text-rose-700 border-rose-200",
    unknown: "bg-slate-100 text-slate-600 border-slate-200",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize ${
        styles[f] || styles.unknown
      }`}
    >
      {f === "stale" ? (
        <AlertTriangle className="h-3 w-3" />
      ) : f === "live" ? (
        <CheckCircle2 className="h-3 w-3" />
      ) : (
        <Clock className="h-3 w-3" />
      )}
      {f}
    </span>
  );
}

export function SourceBadge({
  source,
  asOf,
  classification,
}: {
  source?: string;
  asOf?: string;
  classification?: string;
}) {
  const formatted = asOf ? new Date(asOf).toLocaleTimeString() : "—";
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
      <span className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">
        {source || "unknown"}
      </span>
      <span>as of {formatted}</span>
      {classification && (
        <span className="rounded-md bg-[#EBF6F2] px-1.5 py-0.5 font-medium text-[#0D7C5D]">
          {classification.replace(/_/g, " ")}
        </span>
      )}
    </div>
  );
}

export function SafetyBanner() {
  return (
    <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-[#EBF6F2] px-3.5 py-2 text-xs text-emerald-900">
      <ShieldCheck className="h-4 w-4 shrink-0 text-[#0D7C5D]" />
      <span>
        <strong>Paper Mode:</strong> Live order placement is disabled. All drafts await your review.
      </span>
    </div>
  );
}

export function formatINR(val: number | string | null | undefined): string {
  if (val === null || val === undefined || val === "") return "—";
  const num = Number(val);
  if (Number.isNaN(num)) return String(val);
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(num);
}
