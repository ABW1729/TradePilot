"use client";

import React, { useEffect, useState } from "react";
import { Bookmark, Check, Minus, Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { formatINR } from "@/components/common/Badges";
import { StrategyComparisonBody } from "@/components/cards/StructuredCards";

interface LegDraft {
  side: "BUY" | "SELL";
  option_type: "CE" | "PE" | "";
  strike: string;
  lots: number;
  entry_price: string;
}

const FALLBACK_UNDERLYINGS: { symbol: string; category: string; lot_size?: number }[] = [];

type PresetId =
  | "bull_call_spread"
  | "bull_put_spread"
  | "bear_put_spread"
  | "bear_call_spread"
  | "iron_condor"
  | "iron_butterfly"
  | "call_butterfly"
  | "long_straddle"
  | "short_straddle"
  | "long_strangle"
  | "short_strangle";

const PRESET_STRATEGIES: { id: PresetId; label: string; bias: "Bullish" | "Bearish" | "Neutral" | "Volatile" }[] = [
  { id: "bull_call_spread", label: "Bull Call Spread", bias: "Bullish" },
  { id: "bull_put_spread", label: "Bull Put Spread", bias: "Bullish" },
  { id: "bear_put_spread", label: "Bear Put Spread", bias: "Bearish" },
  { id: "bear_call_spread", label: "Bear Call Spread", bias: "Bearish" },
  { id: "iron_condor", label: "Iron Condor", bias: "Neutral" },
  { id: "iron_butterfly", label: "Iron Butterfly", bias: "Neutral" },
  { id: "call_butterfly", label: "Long Call Butterfly", bias: "Neutral" },
  { id: "long_straddle", label: "Long Straddle", bias: "Volatile" },
  { id: "short_straddle", label: "Short Straddle", bias: "Neutral" },
  { id: "long_strangle", label: "Long Strangle", bias: "Volatile" },
  { id: "short_strangle", label: "Short Strangle", bias: "Neutral" },
];

function strikeStepFor(underlying: string, spot: number): number {
  const u = underlying.toUpperCase();
  if (u === "NIFTY" || u === "FINNIFTY" || u === "MIDCPNIFTY") return 50;
  if (u === "BANKNIFTY" || u === "SENSEX") return 100;
  if (u === "CRUDEOIL") return 50;
  if (u === "GOLD") return 500;
  if (u === "SILVER") return 1000;
  if (spot > 2000) return 50;
  if (spot > 500) return 20;
  return 10;
}

export function StrategyBuilder() {
  const [name, setName] = useState("NIFTY Bull Call Spread");
  const [underlying, setUnderlying] = useState("NIFTY");
  const [availableUnderlyings, setAvailableUnderlyings] = useState<
    { symbol: string; category: string; lot_size?: number }[]
  >(FALLBACK_UNDERLYINGS);
  const [expiries, setExpiries] = useState<string[]>([]);
  const [expiry, setExpiry] = useState("");
  const [chainStrikes, setChainStrikes] = useState<any[]>([]);
  const [lotSize, setLotSize] = useState(65);
  const [legs, setLegs] = useState<LegDraft[]>([]);
  const [saved, setSaved] = useState<any[]>([]);
  const [activeResult, setActiveResult] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [activePreset, setActivePreset] = useState<PresetId>("bull_call_spread");
  const [presetLoading, setPresetLoading] = useState<PresetId | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSaved = () => {
    api.listStrategies().then(setSaved).catch(() => {});
  };

  useEffect(() => {
    loadSaved();
    api
      .optionUnderlyings()
      .then((list) => {
        if (Array.isArray(list) && list.length > 0) setAvailableUnderlyings(list);
      })
      .catch(() => {});
  }, []);

  // Load real lot size, expiry dropdown options, and live ATM strikes whenever underlying changes
  useEffect(() => {
    const sym = underlying.trim().toUpperCase();
    if (!sym) return;
    let cancelled = false;
    setError(null);

    Promise.all([
      api.indstocksLotSize(sym).catch(() => ({ lot_size: 1 })),
      api.expiries(sym).catch(() => [] as string[]),
    ]).then(([lotRes, expList]) => {
      if (cancelled) return;
      const ls = Math.max(1, Number((lotRes as any)?.lot_size || 1));
      const arr = Array.isArray(expList) ? expList : [];
      const nextExpiry = arr[0] || "";
      setLotSize(ls);
      setExpiries(arr);
      setExpiry(nextExpiry);
      // Immediately re-fill strikes & live LTPs for the newly selected underlying
      applyPreset(activePreset, sym, ls, nextExpiry);
    });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [underlying]);

  const buildPayload = (save: boolean) => ({
    name,
    underlying,
    expiry: expiry || expiries[0],
    save,
    legs: legs.map((l) => ({
      side: l.side,
      option_type: l.option_type || null,
      strike: l.strike ? Number(l.strike) : null,
      quantity: Math.max(1, Number(l.lots)) * lotSize,
      entry_price: Number(l.entry_price),
    })),
  });

  const handleAnalyze = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!expiry && !expiries[0]) {
      setError("No expiry available for this underlying.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.saveStrategy(buildPayload(false));
      setActiveResult({ ...res, saved: false });
    } catch (err: any) {
      setError(err?.message || "Failed to analyze strategy.");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCurrent = async () => {
    if (!activeResult || activeResult.saved) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveStrategy(buildPayload(true));
      setActiveResult({ ...res, saved: true });
      loadSaved();
    } catch (err: any) {
      setError(err?.message || "Failed to save strategy.");
    } finally {
      setSaving(false);
    }
  };

  const applyPreset = async (
    presetId: PresetId,
    overrideUnderlying?: string,
    overrideLotSize?: number,
    overrideExpiry?: string
  ) => {
    const meta = PRESET_STRATEGIES.find((p) => p.id === presetId);
    if (!meta) return;
    const targetUnd = (overrideUnderlying || underlying).toUpperCase();
    const targetLot = overrideLotSize ?? lotSize;
    const targetExp = overrideExpiry !== undefined ? overrideExpiry : expiry;
    setActivePreset(presetId);
    setPresetLoading(presetId);
    setError(null);
    try {
      let spot = 0;
      let chainStrikes: any[] = [];
      try {
        const chain = await api.optionChain(targetUnd, targetExp || undefined);
        spot = Number(chain?.spot_price || 0);
        chainStrikes = Array.isArray(chain?.strikes) ? chain.strikes : [];
        setChainStrikes(chainStrikes);
      } catch {
        setChainStrikes([]);
      }
      if (!spot || spot <= 0) {
        try {
          const q = await api.quote(targetUnd);
          spot = Number(q?.ltp || 0);
        } catch {
          // final safe fallback
        }
      }
      if (!spot || spot <= 0) {
        setError(`Could not fetch live spot price for ${targetUnd}.`);
        return;
      }

      const step = strikeStepFor(targetUnd, spot);
      const atm = Math.round(spot / step) * step;

      const lookupLtp = (strike: number, optType: "CE" | "PE", fallback: number): string => {
        if (chainStrikes.length) {
          const row = chainStrikes.reduce((best: any, cur: any) =>
            Math.abs(Number(cur.strike) - strike) < Math.abs(Number(best?.strike ?? Infinity) - strike)
              ? cur
              : best
          );
          const ltp = optType === "CE" ? row?.ce?.ltp : row?.pe?.ltp;
          if (ltp !== undefined && ltp !== null && Number(ltp) > 0) {
            return Number(ltp).toFixed(2);
          }
        }
        return fallback.toFixed(2);
      };

      const makeLeg = (side: "BUY" | "SELL", optType: "CE" | "PE", offsetSteps: number, qtyMult = 1): LegDraft => {
        const s = atm + offsetSteps * step;
        const dist = Math.abs(offsetSteps);
        const est = Math.max(5, Math.round(step * Math.max(0.4, 2.2 - dist * 0.45)));
        return {
          side,
          option_type: optType,
          strike: String(s),
          lots: qtyMult,
          entry_price: lookupLtp(s, optType, est),
        };
      };

      let nextLegs: LegDraft[];
      switch (presetId) {
        case "bull_call_spread":
          nextLegs = [makeLeg("BUY", "CE", 0), makeLeg("SELL", "CE", 2)];
          break;
        case "bull_put_spread":
          nextLegs = [makeLeg("SELL", "PE", 0), makeLeg("BUY", "PE", -2)];
          break;
        case "bear_put_spread":
          nextLegs = [makeLeg("BUY", "PE", 0), makeLeg("SELL", "PE", -2)];
          break;
        case "bear_call_spread":
          nextLegs = [makeLeg("SELL", "CE", 0), makeLeg("BUY", "CE", 2)];
          break;
        case "iron_condor":
          nextLegs = [
            makeLeg("BUY", "PE", -4),
            makeLeg("SELL", "PE", -2),
            makeLeg("SELL", "CE", 2),
            makeLeg("BUY", "CE", 4),
          ];
          break;
        case "iron_butterfly":
          nextLegs = [
            makeLeg("BUY", "PE", -2),
            makeLeg("SELL", "PE", 0),
            makeLeg("SELL", "CE", 0),
            makeLeg("BUY", "CE", 2),
          ];
          break;
        case "call_butterfly":
          nextLegs = [
            makeLeg("BUY", "CE", -2, 1),
            makeLeg("SELL", "CE", 0, 2),
            makeLeg("BUY", "CE", 2, 1),
          ];
          break;
        case "long_straddle":
          nextLegs = [makeLeg("BUY", "CE", 0), makeLeg("BUY", "PE", 0)];
          break;
        case "short_straddle":
          nextLegs = [makeLeg("SELL", "CE", 0), makeLeg("SELL", "PE", 0)];
          break;
        case "long_strangle":
          nextLegs = [makeLeg("BUY", "PE", -2), makeLeg("BUY", "CE", 2)];
          break;
        case "short_strangle":
          nextLegs = [makeLeg("SELL", "PE", -2), makeLeg("SELL", "CE", 2)];
          break;
      }

      setName(`${targetUnd} ${meta.label}`);
      setLegs(nextLegs);
    } finally {
      setPresetLoading(null);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
      {/* Left: Builder + Analysis Box */}
      <div className="space-y-5 lg:col-span-2">
        <form
          onSubmit={handleAnalyze}
          className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Build &amp; Analyse Strategy</h3>
              <p className="text-[11px] text-slate-500">
                Backtested on real 90-day INDstocks 1D candles
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                setLegs((prev) => [
                  ...prev,
                  {
                    side: "BUY",
                    option_type: "CE",
                    strike: prev[0]?.strike || "",
                    lots: 1,
                    entry_price: prev[0]?.entry_price || "",
                  },
                ])
              }
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              <Plus className="h-3.5 w-3.5" /> Add Leg
            </button>
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
            <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Predefined Strategies (auto-fills ATM strikes &amp; live premiums)
            </div>
            <div className="flex flex-wrap gap-1.5">
              {PRESET_STRATEGIES.map((p) => {
                const badgeCls =
                  p.bias === "Bullish"
                    ? "bg-emerald-50 text-emerald-700 border-emerald-200/80"
                    : p.bias === "Bearish"
                    ? "bg-rose-50 text-rose-700 border-rose-200/80"
                    : p.bias === "Volatile"
                    ? "bg-amber-50 text-amber-700 border-amber-200/80"
                    : "bg-sky-50 text-sky-700 border-sky-200/80";
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={presetLoading !== null}
                    onClick={() => applyPreset(p.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition hover:shadow-sm disabled:opacity-50 ${badgeCls}`}
                  >
                    <span>{presetLoading === p.id ? "Loading..." : p.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Strategy Name
              </label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Strategy name"
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900"
              />
            </div>

            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Underlying
              </label>
              <select
                value={underlying}
                onChange={(e) => setUnderlying(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-900"
              >
                {(["Indices", "Commodities", "Stocks"] as const).map((cat) => {
                  const items = availableUnderlyings.filter((u) => u.category === cat);
                  if (!items.length) return null;
                  return (
                    <optgroup key={cat} label={cat}>
                      {items.map((u) => (
                        <option key={u.symbol} value={u.symbol}>
                          {u.symbol}
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
                {!availableUnderlyings.length && (
                  <option value={underlying}>{underlying}</option>
                )}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Expiry
              </label>
              <select
                value={expiry}
                onChange={(e) => setExpiry(e.target.value)}
                disabled={expiries.length === 0}
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-900 disabled:opacity-50"
              >
                {expiries.length === 0 ? (
                  <option value="">No expiries</option>
                ) : (
                  expiries.map((exp) => (
                    <option key={exp} value={exp}>
                      {exp}
                    </option>
                  ))
                )}
              </select>
            </div>
          </div>

          <div className="space-y-2">
            {legs.map((leg, i) => {
              const safeLots = Math.max(1, Number(leg.lots) || 1);
              const entryNum = Math.max(0, Number(leg.entry_price) || 0);
              const legQty = safeLots * lotSize;
              const legCost = legQty * entryNum;
              return (
              <div key={i} className="grid grid-cols-2 gap-2 sm:grid-cols-7">
                <select
                  value={leg.side}
                  onChange={(e) =>
                    setLegs((prev) =>
                      prev.map((l, idx) => (idx === i ? { ...l, side: e.target.value as "BUY" | "SELL" } : l))
                    )
                  }
                  className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs"
                >
                  <option value="BUY">BUY</option>
                  <option value="SELL">SELL</option>
                </select>
                <select
                  value={leg.option_type}
                  onChange={(e) => {
                    const nextOpt = e.target.value as "CE" | "PE" | "";
                    setLegs((prev) =>
                      prev.map((l, idx) => {
                        if (idx !== i) return l;
                        let nextPrice = l.entry_price;
                        if (nextOpt && chainStrikes.length && l.strike) {
                          const row = chainStrikes.find((r) => String(r.strike) === String(l.strike));
                          const ltp = nextOpt === "CE" ? row?.ce?.ltp : row?.pe?.ltp;
                          if (ltp !== undefined && ltp !== null && Number(ltp) > 0) {
                            nextPrice = Number(ltp).toFixed(2);
                          }
                        }
                        return { ...l, option_type: nextOpt, entry_price: nextPrice };
                      })
                    );
                  }}
                  className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs"
                >
                  <option value="CE">CE (Call)</option>
                  <option value="PE">PE (Put)</option>
                  <option value="">FUT / EQ</option>
                </select>
                <select
                  value={leg.strike}
                  disabled={!leg.option_type || chainStrikes.length === 0}
                  onChange={(e) => {
                    const nextStrike = e.target.value;
                    setLegs((prev) =>
                      prev.map((l, idx) => {
                        if (idx !== i) return l;
                        let nextPrice = l.entry_price;
                        if (l.option_type && chainStrikes.length) {
                          const row = chainStrikes.find((r) => String(r.strike) === nextStrike);
                          const ltp = l.option_type === "CE" ? row?.ce?.ltp : row?.pe?.ltp;
                          if (ltp !== undefined && ltp !== null && Number(ltp) > 0) {
                            nextPrice = Number(ltp).toFixed(2);
                          }
                        }
                        return { ...l, strike: nextStrike, entry_price: nextPrice };
                      })
                    );
                  }}
                  className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-medium text-slate-900 disabled:opacity-50"
                >
                  {!leg.option_type ? (
                    <option value="">—</option>
                  ) : chainStrikes.length === 0 ? (
                    <option value={leg.strike}>{leg.strike || "Loading..."}</option>
                  ) : (
                    <>
                      {leg.strike &&
                        !chainStrikes.some((r) => String(r.strike) === String(leg.strike)) && (
                          <option value={leg.strike}>{leg.strike}</option>
                        )}
                      {chainStrikes.map((row) => (
                        <option key={String(row.strike)} value={String(row.strike)}>
                          {row.strike}
                        </option>
                      ))}
                    </>
                  )}
                </select>
                <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-1.5 py-1 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      setLegs((prev) =>
                        prev.map((l, idx) =>
                          idx === i ? { ...l, lots: Math.max(1, (Number(l.lots) || 1) - 1) } : l
                        )
                      )
                    }
                    className="flex h-6 w-6 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-200/70"
                    aria-label="Decrease lots"
                  >
                    <Minus className="h-3 w-3" />
                  </button>
                  <span
                    className="tabular-nums px-1 font-semibold text-slate-900"
                    title={`${safeLots} lot${safeLots > 1 ? "s" : ""} = ${legQty} qty`}
                  >
                    {safeLots}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setLegs((prev) =>
                        prev.map((l, idx) =>
                          idx === i ? { ...l, lots: (Number(l.lots) || 1) + 1 } : l
                        )
                      )
                    }
                    className="flex h-6 w-6 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-200/70"
                    aria-label="Increase lots"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                </div>
                <input
                  value={leg.entry_price}
                  onChange={(e) =>
                    setLegs((prev) =>
                      prev.map((l, idx) => (idx === i ? { ...l, entry_price: e.target.value } : l))
                    )
                  }
                  placeholder="Entry ₹"
                  title="Entry price per unit"
                  className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs"
                />
                <div
                  className={`tabular-nums flex items-center rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-semibold ${
                    leg.side === "BUY" ? "text-rose-700" : "text-emerald-700"
                  }`}
                  title={`${safeLots} lot${safeLots > 1 ? "s" : ""} × ${lotSize} qty × ₹${entryNum}`}
                >
                  {leg.side === "BUY" ? "−" : "+"}
                  {formatINR(legCost)}
                </div>
                <button
                  type="button"
                  disabled={legs.length <= 1}
                  onClick={() => setLegs((prev) => prev.filter((_, idx) => idx !== i))}
                  className="inline-flex items-center justify-center rounded-xl border border-slate-200 text-slate-400 hover:border-rose-200 hover:text-rose-600 disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              );
            })}
          </div>

          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {error}
            </div>
          )}

          {(() => {
            const netCash = legs.reduce((sum, l) => {
              const cost = Math.max(1, Number(l.lots) || 1) * lotSize * (Number(l.entry_price) || 0);
              return sum + (l.side === "SELL" ? cost : -cost);
            }, 0);
            const isCredit = netCash >= 0;
            return (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-xl bg-[#0D7C5D] px-5 py-2 text-xs font-semibold text-white hover:bg-[#0A664C] disabled:opacity-50"
                >
                  {busy ? "Analysing..." : "Analyse"}
                </button>
                <div className="tabular-nums rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs">
                  <span className="text-slate-500">
                    {isCredit ? "Net Credit: " : "Est. Cost (Debit): "}
                  </span>
                  <strong className={isCredit ? "text-emerald-700" : "text-slate-900"}>
                    {formatINR(Math.abs(netCash))}
                  </strong>
                </div>
              </div>
            );
          })()}
        </form>

        {/* Active Analysis + Real Historical Backtest Box with Save button */}
        {activeResult && (
          <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900">
                {activeResult.name} — Payoff &amp; Backtest
              </h3>
              <button
                type="button"
                disabled={saving || !!activeResult.saved}
                onClick={handleSaveCurrent}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition ${
                  activeResult.saved
                    ? "border border-emerald-200 bg-[#EBF6F2] text-[#0D7C5D]"
                    : "bg-[#0D7C5D] text-white hover:bg-[#0A664C] disabled:opacity-50"
                }`}
              >
                {activeResult.saved ? (
                  <>
                    <Check className="h-3.5 w-3.5" /> Saved
                  </>
                ) : (
                  <>
                    <Bookmark className="h-3.5 w-3.5" /> {saving ? "Saving..." : "Save Strategy"}
                  </>
                )}
              </button>
            </div>
            {activeResult.backtest?.ok && (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                <Metric label="Windows Tested" value={String(activeResult.backtest.windows_tested)} />
                <Metric label="Win Rate" value={`${activeResult.backtest.win_rate_pct}%`} />
                <Metric label="Avg 5d P&L" value={formatINR(activeResult.backtest.avg_window_pnl)} />
                <Metric label="Max Drawdown" value={formatINR(activeResult.backtest.max_drawdown)} />
                <Metric label="Best Window" value={formatINR(activeResult.backtest.best_pnl)} />
              </div>
            )}
            <StrategyComparisonBody data={{ strategies: [activeResult.analysis] }} />
          </div>
        )}
      </div>

      {/* Right Sidebar: Your Saved Strategies */}
      <div className="lg:col-span-1">
        <div className="sticky top-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">Your Saved Strategies</h3>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
              {saved.length}
            </span>
          </div>
          {saved.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-400">
              No saved strategies yet. Click <strong>Analyse</strong>, then <strong>Save Strategy</strong> inside the analysis box.
            </p>
          ) : (
            <div className="max-h-[70vh] space-y-2 overflow-y-auto pr-0.5">
              {saved.map((st) => (
                <div
                  key={st.strategy_id}
                  className="flex items-start justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs transition hover:border-[#0D7C5D]/40"
                >
                  <button
                    type="button"
                    onClick={() => setActiveResult({ ...st, saved: true })}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="truncate font-semibold text-slate-900">{st.name}</div>
                    <div className="mt-0.5 text-[11px] text-slate-500">
                      {st.underlying} · {st.legs?.length || 0} legs
                      {st.backtest?.ok ? ` · Win ${st.backtest.win_rate_pct}%` : ""}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await api.deleteStrategy(st.strategy_id);
                      if (activeResult?.strategy_id === st.strategy_id) setActiveResult(null);
                      loadSaved();
                    }}
                    className="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    title="Delete saved strategy"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
      <div className="text-[10px] font-medium uppercase tracking-wider text-slate-400">{label}</div>
      <div className="tabular-nums mt-0.5 text-xs font-bold text-slate-900">{value}</div>
    </div>
  );
}
