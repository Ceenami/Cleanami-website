"use client";

import { useEffect, useState } from "react";

const CACHE_TTL_MS = 5000;

let cachedValue: boolean | null = null;
let cachedAt = 0;
let inFlight: Promise<boolean | null> | null = null;

function fetchPromoCodesEnabled(): Promise<boolean | null> {
  if (cachedValue !== null && Date.now() - cachedAt < CACHE_TTL_MS) {
    return Promise.resolve(cachedValue);
  }
  if (inFlight) return inFlight;

  inFlight = fetch("/api/promo/status", { cache: "no-store" })
    .then(async (res): Promise<boolean | null> => {
      if (!res.ok) return null;
      const data = (await res.json()) as { enabled?: unknown };
      return typeof data.enabled === "boolean" ? data.enabled : null;
    })
    .catch(() => null)
    .then((enabled) => {
      // Only cache authoritative responses; never cache transient errors as disabled.
      if (enabled !== null) {
        cachedValue = enabled;
        cachedAt = Date.now();
      }
      return enabled;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

/**
 * Reads the global promo-codes switch from `/api/promo/status`.
 * Returns `null` while loading or when the status check fails (unknown),
 * `true` when enabled, and `false` only on an authoritative disabled response.
 */
export function usePromoCodesEnabled(initial?: boolean): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(
    initial !== undefined
      ? initial
      : cachedValue !== null && Date.now() - cachedAt < CACHE_TTL_MS
        ? cachedValue
        : null
  );

  useEffect(() => {
    if (initial !== undefined) {
      setEnabled(initial);
      return;
    }

    let cancelled = false;
    void fetchPromoCodesEnabled().then((value) => {
      if (!cancelled) setEnabled(value);
    });

    return () => {
      cancelled = true;
    };
  }, [initial]);

  return enabled;
}
