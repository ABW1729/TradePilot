"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ShieldCheck, Sparkles } from "lucide-react";
import { api, setAuthToken } from "@/lib/api";

export default function LoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const pwChecks = [
    { label: "8+ characters", ok: password.length >= 8 },
    { label: "One uppercase letter (A–Z)", ok: /[A-Z]/.test(password) },
    { label: "One lowercase letter (a–z)", ok: /[a-z]/.test(password) },
    { label: "One number (0–9)", ok: /\d/.test(password) },
    { label: "One special character (!@#$%^&*)", ok: /[^A-Za-z0-9]/.test(password) },
  ];
  const pwStrong = pwChecks.every((c) => c.ok);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode === "register" && !pwStrong) {
      setError("Please meet all password requirements below.");
      return;
    }
    setBusy(true);
    try {
      const res =
        mode === "login"
          ? await api.login(email, password)
          : await api.register(email, password, name || undefined);
      setAuthToken(res.token);
      router.push("/");
      router.refresh();
    } catch (err: any) {
      setError(err?.message || "Authentication failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#F6F7F9] p-6 text-slate-900">
      <div className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-8 shadow-sm">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#0D7C5D] text-white shadow-sm">
            <Sparkles className="h-5 w-5" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            {mode === "login" ? "Welcome back to TradePilot" : "Create your Paper Account"}
          </h1>
          <p className="mt-1.5 text-sm text-slate-500">
            {mode === "login"
              ? "Sign in to access your saved strategies, orders, and portfolio."
              : "Start with ₹10,00,000 simulated balance persisted locally."}
          </p>
        </div>

        <form onSubmit={submit} className="space-y-4 text-sm">
          {mode === "register" && (
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-600">Full Name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Aniket"
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-slate-900 focus:border-[#0D7C5D] focus:outline-none"
              />
            </label>
          )}
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-600">Email</span>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-slate-900 focus:border-[#0D7C5D] focus:outline-none"
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-600">Password</span>
            <input
              type="password"
              required
              minLength={mode === "register" ? 8 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === "register" ? "Strong password (8+ chars)" : "Enter password"}
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-slate-900 focus:border-[#0D7C5D] focus:outline-none"
            />
          </label>
          {mode === "register" && (
            <ul className="grid grid-cols-1 gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] sm:grid-cols-2">
              {pwChecks.map((c) => (
                <li
                  key={c.label}
                  className={c.ok ? "font-medium text-emerald-700" : "text-slate-500"}
                >
                  {c.ok ? "✓ " : "○ "}
                  {c.label}
                </li>
              ))}
            </ul>
          )}

          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-xl bg-[#0D7C5D] py-3 text-sm font-semibold text-white transition hover:bg-[#0A664C] disabled:opacity-50"
          >
            {busy ? "Please wait..." : mode === "login" ? "Sign In" : "Create Account"}
          </button>
        </form>

        <div className="mt-5 text-center text-xs text-slate-500">
          {mode === "login" ? (
            <>
              Don&apos;t have an account?{" "}
              <button
                type="button"
                onClick={() => {
                  setMode("register");
                  setError(null);
                }}
                className="font-semibold text-[#0D7C5D] hover:underline"
              >
                Create one
              </button>
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button
                type="button"
                onClick={() => {
                  setMode("login");
                  setError(null);
                }}
                className="font-semibold text-[#0D7C5D] hover:underline"
              >
                Sign in
              </button>
            </>
          )}
        </div>

        <div className="mt-6 flex items-center justify-center gap-2 border-t border-slate-100 pt-4 text-[11px] text-slate-400">
          <ShieldCheck className="h-3.5 w-3.5 text-[#0D7C5D]" />
          <span>Paper-only workspace · Passwords hashed locally with scrypt</span>
        </div>
      </div>

      <Link href="/" className="mt-5 text-xs font-medium text-slate-500 hover:text-slate-800">
        ← Back to TradePilot Workspace
      </Link>
    </div>
  );
}
