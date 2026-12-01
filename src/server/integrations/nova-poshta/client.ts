import { DomainError } from "@/server/errors";

/**
 * Nova Poshta JSON API 2.0 (D-078): one POST endpoint, `apiKey` + `modelName` + `calledMethod` +
 * `methodProperties`; every answer is `{ success, data[], errors[], warnings[], errorCodes[] }`.
 * Written by the commonly known format with the owner's consent (the official pages are behind a
 * Cloudflare check here) — TODO(D-078): check every call on the first real key.
 * The key lives only in the server environment (`NOVA_POSHTA_API_KEY`) and is never logged or sent to a
 * browser; nothing is called without it.
 */
export const NP_API_URL = "https://api.novaposhta.ua/v2.0/json/";
/** Printed waybill (PDF) — fetched by our server, the key never reaches the browser. */
export const NP_PRINT_URL = "https://my.novaposhta.ua/orders/printDocument/orders[]/";
const TIMEOUT_MS = 20_000;

export class NovaPoshtaError extends Error {
  constructor(
    message: string,
    /** A timeout or a server error: safe to try again. A refusal (wrong data) is not. */
    readonly retryable: boolean,
    readonly codes: string[] = [],
  ) {
    super(message);
    this.name = "NovaPoshtaError";
  }
}

export type NpHttp = (request: { url: string; body?: string; signal: AbortSignal }) => Promise<{ status: number; contentType: string; body: Uint8Array }>;

let httpOverride: NpHttp | undefined;

/** Tests only: replace the HTTP call (undefined restores the real fetch). */
export function setNovaPoshtaHttp(http: NpHttp | undefined): void {
  httpOverride = http;
}

const realHttp: NpHttp = async ({ url, body, signal }) => {
  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body,
    signal,
  });
  return { status: res.status, contentType: res.headers.get("content-type") ?? "", body: new Uint8Array(await res.arrayBuffer()) };
};

export function novaPoshtaKey(): string | null {
  return process.env.NOVA_POSHTA_API_KEY?.trim() || null;
}

function requireKey(): string {
  const key = novaPoshtaKey();
  if (!key) throw new DomainError("NOT_CONFIGURED", "Nova Poshta API key is not set (NOVA_POSHTA_API_KEY)");
  return key;
}

type NpAnswer<T> = { success?: boolean; data?: T[]; errors?: unknown; warnings?: unknown; errorCodes?: unknown };

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : v && typeof v === "object" ? Object.values(v).map(String) : [];

async function send(url: string, body: string | undefined) {
  const http = httpOverride ?? realHttp;
  try {
    return await http({ url, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new NovaPoshtaError(timeout ? "Nova Poshta did not answer in time" : "Nova Poshta is unreachable", true);
  }
}

/** One API call. Returns `data`; a refusal becomes a NovaPoshtaError with Nova Poshta's own words. */
export async function npCall<T>(modelName: string, calledMethod: string, methodProperties: Record<string, unknown>): Promise<T[]> {
  const apiKey = requireKey();
  const res = await send(NP_API_URL, JSON.stringify({ apiKey, modelName, calledMethod, methodProperties }));
  if (res.status >= 500 || res.status === 429) throw new NovaPoshtaError(`Nova Poshta answered ${res.status}`, true);
  if (res.status >= 400) throw new NovaPoshtaError(`Nova Poshta answered ${res.status}`, false);
  let answer: NpAnswer<T>;
  try {
    answer = JSON.parse(new TextDecoder().decode(res.body)) as NpAnswer<T>;
  } catch {
    throw new NovaPoshtaError("Nova Poshta sent an unreadable answer", true);
  }
  if (!answer.success) {
    const errors = strings(answer.errors);
    throw new NovaPoshtaError(errors.join("; ") || "Nova Poshta refused the request", false, strings(answer.errorCodes));
  }
  return Array.isArray(answer.data) ? answer.data : [];
}

/** The printed waybill as PDF bytes. */
export async function npPrintPdf(number: string): Promise<Uint8Array> {
  const apiKey = requireKey();
  if (!/^\d{10,20}$/.test(number)) throw new DomainError("VALIDATION", "Waybill number: 10–20 digits");
  const res = await send(`${NP_PRINT_URL}${number}/type/pdf/apiKey/${encodeURIComponent(apiKey)}`, undefined);
  if (res.status >= 400) throw new NovaPoshtaError(`Nova Poshta answered ${res.status}`, res.status >= 500);
  if (!res.contentType.includes("pdf")) throw new NovaPoshtaError("Nova Poshta did not send a PDF", false);
  return res.body;
}
