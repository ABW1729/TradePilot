"use client";

import { useSyncExternalStore } from "react";

type TickListener = () => void;

const tickMap = new Map<string, any>();
const depthMap = new Map<string, any>();
const tickListeners = new Map<string, Set<TickListener>>();
const depthListeners = new Map<string, Set<TickListener>>();
const globalTickListeners = new Set<TickListener>();
const globalDepthListeners = new Set<TickListener>();

function bareKey(id: string): string {
  return id.includes(":") ? id.split(":")[1] : id;
}

function notifyKey(map: Map<string, Set<TickListener>>, key: string) {
  const subs = map.get(key);
  if (subs) {
    subs.forEach((cb) => cb());
  }
}

let tickSnapshotVersion = 0;

export function publishTicks(batch: Record<string, any>) {
  const keys = Object.keys(batch);
  if (!keys.length) return;
  for (const k of keys) {
    tickMap.set(k, batch[k]);
    notifyKey(tickListeners, k);
  }
  tickSnapshotVersion += 1;
  globalTickListeners.forEach((cb) => cb());
}

export function publishDepths(batch: Record<string, any>) {
  const keys = Object.keys(batch);
  if (!keys.length) return;
  for (const k of keys) {
    depthMap.set(k, batch[k]);
    notifyKey(depthListeners, k);
  }
  globalDepthListeners.forEach((cb) => cb());
}

export function getLiveTick(instrumentId: string): any | undefined {
  if (!instrumentId) return undefined;
  return tickMap.get(instrumentId) ?? tickMap.get(bareKey(instrumentId));
}

export function getLiveDepth(instrumentId: string): any | undefined {
  if (!instrumentId) return undefined;
  return depthMap.get(instrumentId) ?? depthMap.get(bareKey(instrumentId));
}

export function useLiveTick(instrumentId: string): any | undefined {
  const bare = instrumentId ? bareKey(instrumentId) : "";
  return useSyncExternalStore(
    (cb) => {
      if (!instrumentId) return () => {};
      for (const k of instrumentId === bare ? [instrumentId] : [instrumentId, bare]) {
        let s = tickListeners.get(k);
        if (!s) {
          s = new Set();
          tickListeners.set(k, s);
        }
        s.add(cb);
      }
      return () => {
        for (const k of instrumentId === bare ? [instrumentId] : [instrumentId, bare]) {
          tickListeners.get(k)?.delete(cb);
        }
      };
    },
    () => (instrumentId ? tickMap.get(instrumentId) ?? tickMap.get(bare) : undefined),
    () => undefined
  );
}

export function useLiveDepth(instrumentId: string): any | undefined {
  const bare = instrumentId ? bareKey(instrumentId) : "";
  return useSyncExternalStore(
    (cb) => {
      if (!instrumentId) return () => {};
      for (const k of instrumentId === bare ? [instrumentId] : [instrumentId, bare]) {
        let s = depthListeners.get(k);
        if (!s) {
          s = new Set();
          depthListeners.set(k, s);
        }
        s.add(cb);
      }
      return () => {
        for (const k of instrumentId === bare ? [instrumentId] : [instrumentId, bare]) {
          depthListeners.get(k)?.delete(cb);
        }
      };
    },
    () => (instrumentId ? depthMap.get(instrumentId) ?? depthMap.get(bare) : undefined),
    () => undefined
  );
}

/** Subscribe to tick version updates only inside components that render multiple rows (e.g. OrdersPanel). */
export function useLiveTickVersion(): number {
  return useSyncExternalStore(
    (cb) => {
      globalTickListeners.add(cb);
      return () => {
        globalTickListeners.delete(cb);
      };
    },
    () => tickSnapshotVersion,
    () => 0
  );
}
