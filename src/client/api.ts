"use client";

import { getWebApp } from "./telegram";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown,
  ) {
    super(message);
  }
}

async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  const initData = getWebApp()?.initData;
  if (initData) headers.authorization = `tma ${initData}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  } catch {
    throw new ApiError(0, "NETWORK", "Network error", null);
  }
  const data = (await res.json().catch(() => null)) as { error?: { code: string; message: string; details: unknown } } | null;
  if (!res.ok) {
    throw new ApiError(res.status, data?.error?.code ?? "INTERNAL", data?.error?.message ?? res.statusText, data?.error?.details ?? null);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body: unknown) => request<T>("POST", path, body),
};
