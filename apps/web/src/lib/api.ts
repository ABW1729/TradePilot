export const API_BASE =
  process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export interface SourceAttribution {
  source: string;
  instrument_id?: string | null;
  as_of: string;
  retrieved_at?: string;
  freshness: "live" | "delayed" | "stale" | "unknown";
  classification?: string;
  note?: string | null;
}

export interface StructuredCard {
  type: string;
  schema_version: string;
  title?: string;
  data: Record<string, any>;
  as_of: string;
  source: string;
  freshness: "live" | "delayed" | "stale" | "unknown";
  classification?: string;
  warnings?: string[];
}

export interface ChatResponse {
  session_id: string;
  trace_id: string;
  intent: string;
  message: string;
  cards: StructuredCard[];
  sources: SourceAttribution[];
  warnings: string[];
  tool_calls: { tool: string; ok: boolean; latency_ms: number }[];
  account_mode: string;
  latency_ms: number;
}

export interface TraderPreferences {
  user_id: string;
  preferred_language: string;
  preferred_response_detail: "concise" | "standard" | "detailed";
  preferred_instruments: string[];
  preferred_watchlists: string[];
  preferred_chart_interval: string;
  preferred_display_units: "INR" | "points";
  voice_enabled: boolean;
  saved_workflows: string[];
  updated_at?: string;
}

export function getAuthToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem("tradepilot-auth-token");
}

export function setAuthToken(token: string | null): void {
  if (typeof window === "undefined") return;
  if (token) window.localStorage.setItem("tradepilot-auth-token", token);
  else window.localStorage.removeItem("tradepilot-auth-token");
}

export function formatApiError(raw: unknown, fallback = "Something went wrong."): string {
  const tryParse = (val: unknown): string | null => {
    if (typeof val === "string") {
      const trimmed = val.trim();
      const firstBrace = trimmed.indexOf("{");
      const lastBrace = trimmed.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          const inner = tryParse(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)));
          if (inner) return inner;
        } catch {
          // fall through to raw string
        }
      }
      return trimmed || null;
    }
    if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      for (const key of ["detail", "message", "error_description", "error"]) {
        if (obj[key] !== undefined && obj[key] !== null) {
          const inner = tryParse(obj[key]);
          if (inner) return inner;
        }
      }
    }
    return null;
  };
  return tryParse(raw) || fallback;
}

function extractErrorMessage(rawText: string, status: number, statusText: string): string {
  return formatApiError(rawText, `${status} ${statusText}`.trim());
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getAuthToken();
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers || {}),
    },
    cache: "no-store",
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(extractErrorMessage(text, res.status, res.statusText));
  }
  return res.json();
}

export const api = {
  health: () => fetchJson<any>("/api/v1/health"),
  chat: (message: string, sessionId?: string) =>
    fetchJson<ChatResponse>("/api/v1/chat", {
      method: "POST",
      body: JSON.stringify({
        session_id: sessionId || null,
        message,
        account_mode: "paper",
        response_mode: "structured",
        channel: "web",
      }),
    }),
  voiceQuery: (transcript: string, confidence: number, sessionId?: string) =>
    fetchJson<any>("/api/v1/voice/query", {
      method: "POST",
      body: JSON.stringify({
        session_id: sessionId || null,
        transcript,
        confidence,
        account_mode: "paper",
      }),
    }),
  quote: (instrumentId: string) =>
    fetchJson<any>(`/api/v1/market/quote/${encodeURIComponent(instrumentId)}`),
  depth: (instrumentId: string) =>
    fetchJson<any>(`/api/v1/market/depth/${encodeURIComponent(instrumentId)}`),
  marketStatus: () => fetchJson<any>("/api/v1/market/status"),
  optionUnderlyings: () =>
    fetchJson<{ symbol: string; category: string; lot_size: number }[]>(
      "/api/v1/derivatives/underlyings"
    ),
  expiries: (underlying: string) =>
    fetchJson<string[]>(`/api/v1/derivatives/expiries/${encodeURIComponent(underlying)}`),
  optionChain: (underlying: string, expiry?: string) =>
    fetchJson<any>(
      `/api/v1/derivatives/option-chain/${encodeURIComponent(underlying)}${
        expiry ? `?expiry=${encodeURIComponent(expiry)}` : ""
      }`
    ),
  compareStrategies: (underlying: string, strategyNames: string[]) =>
    fetchJson<any>("/api/v1/strategies/compare", {
      method: "POST",
      body: JSON.stringify({ underlying, strategy_names: strategyNames }),
    }),
  portfolioSummary: () => fetchJson<any>("/api/v1/portfolio/summary"),
  listDrafts: () => fetchJson<any[]>("/api/v1/orders/drafts"),
  createDraft: (payload: Record<string, any>) =>
    fetchJson<any>("/api/v1/orders/drafts", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  cancelDraft: (draftId: string) =>
    fetchJson<any>(`/api/v1/orders/drafts/${encodeURIComponent(draftId)}/cancel`, {
      method: "POST",
    }),
  getPreferences: () => fetchJson<TraderPreferences>("/api/v1/preferences"),
  updatePreferences: (update: Partial<TraderPreferences>) =>
    fetchJson<TraderPreferences>("/api/v1/preferences", {
      method: "PUT",
      body: JSON.stringify(update),
    }),
  opsStatus: () => fetchJson<any>("/api/v1/ops/status"),
  simulateOutage: (outage: boolean) =>
    fetchJson<any>("/api/v1/ops/simulate-outage", {
      method: "POST",
      body: JSON.stringify({ outage }),
    }),
  indmoneyStatus: () => fetchJson<any>("/api/v1/mcp/indmoney/status"),
  indmoneyLogout: () =>
    fetchJson<any>("/api/v1/mcp/indmoney/logout", { method: "POST" }),
  indstocksStatus: () => fetchJson<any>("/api/v1/indstocks/status"),
  indstocksGenerateTotp: (totp: string, mpin?: string, clientId?: string) =>
    fetchJson<any>("/api/v1/indstocks/auth/totp", {
      method: "POST",
      body: JSON.stringify({
        totp,
        ...(mpin ? { mpin } : {}),
        ...(clientId ? { client_id: clientId } : {}),
      }),
    }),
  indstocksSetToken: (accessToken: string, clientId?: string, mpin?: string) =>
    fetchJson<any>("/api/v1/indstocks/auth/token", {
      method: "POST",
      body: JSON.stringify({
        access_token: accessToken,
        ...(clientId ? { client_id: clientId } : {}),
        ...(mpin ? { mpin } : {}),
      }),
    }),
  indstocksWsDisconnect: () =>
    fetchJson<any>("/api/v1/indstocks/ws/disconnect", { method: "POST" }),
  indstocksWsStats: () => fetchJson<any>("/api/v1/indstocks/ws/stats"),
  indstocksSync: (sources?: string[]) =>
    fetchJson<any>("/api/v1/indstocks/instruments/sync", {
      method: "POST",
      body: sources ? JSON.stringify({ sources }) : undefined,
    }),
  indstocksCommodityUnderlyings: () =>
    fetchJson<{
      underlyings: { symbol: string; count: number; has_options: boolean; lot_size: number }[];
    }>("/api/v1/indstocks/commodities/underlyings"),
  indstocksCommodities: (underlying: string, month?: string) =>
    fetchJson<any>(
      `/api/v1/indstocks/commodities?underlying=${encodeURIComponent(underlying)}${
        month ? `&month=${encodeURIComponent(month)}` : ""
      }`
    ),
  indstocksHistorical: (wsToken: string, interval = "15minute", days = 5, beforeTs?: number) =>
    fetchJson<any>(
      `/api/v1/indstocks/historical?ws_token=${encodeURIComponent(wsToken)}&interval=${encodeURIComponent(interval)}&days=${days}${
        beforeTs ? `&before_ts=${encodeURIComponent(String(beforeTs))}` : ""
      }`
    ),
  indstocksLotSize: (q: string) =>
    fetchJson<{ symbol: string; lot_size: number }>(
      `/api/v1/indstocks/lot-size?q=${encodeURIComponent(q)}`
    ),
  indstocksUnderlyingBook: (wsToken: string) =>
    fetchJson<{
      found: boolean;
      underlying: {
        ws_token: string;
        trading_symbol: string;
        exchange: string;
        underlying: string;
        option_type: "CE" | "PE" | null;
        kind: "equity" | "future";
      } | null;
    }>(
      `/api/v1/indstocks/underlying-book?ws_token=${encodeURIComponent(wsToken)}`
    ),
  indstocksMtf: (symbol: string) =>
    fetchJson<any>(
      `/api/v1/indstocks/mtf-analysis?symbol=${encodeURIComponent(symbol)}`
    ),
  indstocksSearch: (q: string, segment?: string) =>
    fetchJson<any>(
      `/api/v1/indstocks/instruments/search?q=${encodeURIComponent(q)}${
        segment ? `&segment=${encodeURIComponent(segment)}` : ""
      }`
    ),
  register: (email: string, password: string, name?: string) =>
    fetchJson<any>("/api/v1/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, name }),
    }),
  login: (email: string, password: string) =>
    fetchJson<any>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  me: () => fetchJson<any>("/api/v1/auth/me"),
  listPaperOrders: () => fetchJson<any>("/api/v1/paper/orders"),
  createPaperOrder: (payload: Record<string, any>) =>
    fetchJson<any>("/api/v1/paper/orders", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updatePaperOrder: (orderId: string, payload: Record<string, any>) =>
    fetchJson<any>(`/api/v1/paper/orders/${encodeURIComponent(orderId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  cancelPaperOrder: (orderId: string) =>
    fetchJson<any>(`/api/v1/paper/orders/${encodeURIComponent(orderId)}/cancel`, {
      method: "POST",
    }),
  listStrategies: () => fetchJson<any[]>("/api/v1/paper/strategies"),
  saveStrategy: (payload: Record<string, any>) =>
    fetchJson<any>("/api/v1/paper/strategies", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteStrategy: (strategyId: string) =>
    fetchJson<any>(`/api/v1/paper/strategies/${encodeURIComponent(strategyId)}`, {
      method: "DELETE",
    }),
};
