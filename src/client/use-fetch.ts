"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api";

/**
 * GET with loading / error / reload. State is keyed by URL + reload counter, so a stale response
 * never shows for a new URL, and state only changes in async callbacks.
 */
export function useFetch<T>(url: string | null) {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ key: string; data?: T; error?: ApiError } | null>(null);
  const key = url ? `${url}#${nonce}` : null;

  useEffect(() => {
    if (!url || !key) return;
    let alive = true;
    api
      .get<T>(url)
      .then((data) => alive && setState({ key, data }))
      .catch((error: unknown) =>
        alive && setState({ key, error: error instanceof ApiError ? error : new ApiError(0, "NETWORK", String(error), null) }),
      );
    return () => {
      alive = false;
    };
  }, [url, key]);

  const current = state && state.key === key ? state : null;
  // While reloading the same URL, keep showing the previous data (no flicker, forms keep their state).
  const previous = !current && url && state?.key.startsWith(`${url}#`) ? state : null;
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data: current?.data ?? previous?.data, error: current?.error, loading: Boolean(url) && !current, reload };
}
