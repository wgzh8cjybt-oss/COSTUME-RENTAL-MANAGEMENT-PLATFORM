import { createVerify } from "node:crypto";

/**
 * monobank acquiring (D-064), built from the official OpenAPI 3.0.3 description at
 * https://api.monobank.ua/docs/acquiring.html (read 30.11.2026):
 * - auth: header `X-Token` — the merchant token from web.monobank.ua, or a test token from
 *   api.monobank.ua (test environment: any Luhn-valid card number, no money moves);
 * - POST /api/merchant/invoice/create → { invoiceId, pageUrl };
 * - GET  /api/merchant/invoice/status?invoiceId= → status object (also the webhook body);
 * - POST /api/merchant/invoice/remove — invalidate an invoice that was not paid;
 * - GET  /api/merchant/pubkey → { key }: base64 of a PEM public key (ECDSA) for webhook signatures;
 * - webhook: POST to webHookUrl on every status change (not `expired`), up to 3 tries until HTTP 200,
 *   header `X-Sign` = base64 DER ECDSA signature (SHA-256) of the raw request body;
 * - errors: HTTP 400/403/404/405/429/500 with { errCode, errText }.
 */
export type MonoStatus = "created" | "processing" | "hold" | "success" | "failure" | "reversed" | "expired";

export type MonoInvoiceStatus = {
  invoiceId: string;
  status: MonoStatus;
  failureReason?: string;
  errCode?: string;
  /** Kopecks. */
  amount: number;
  ccy: number;
  /** Final amount after payment and refunds, kopecks. */
  finalAmount?: number;
  createdDate?: string;
  modifiedDate?: string;
  reference?: string;
  destination?: string;
};

export type CreateInvoiceInput = {
  /** Kopecks (UAH). */
  amount: number;
  /** Our reference (order number etc.), returned in statuses and webhooks. */
  reference: string;
  /** Payment purpose shown to the payer. */
  destination: string;
  comment?: string;
  /** Where the payer is sent after paying (GET). */
  redirectUrl?: string;
  /** Where status changes are POSTed. */
  webHookUrl?: string;
  /** Seconds the invoice stays valid (provider default: 24 hours). */
  validity?: number;
};

export interface MonobankApi {
  createInvoice(input: CreateInvoiceInput): Promise<{ invoiceId: string; pageUrl: string }>;
  invoiceStatus(invoiceId: string): Promise<MonoInvoiceStatus>;
  removeInvoice(invoiceId: string): Promise<void>;
  publicKey(): Promise<string>;
}

export class MonobankError extends Error {
  constructor(
    readonly status: number,
    readonly errCode: string | null,
    message: string,
  ) {
    super(message);
  }
}

export class MonobankClient implements MonobankApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = "https://api.monobank.ua",
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: { "X-Token": this.token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      let errCode: string | null = null;
      let errText = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as { errCode?: string; errText?: string };
        errCode = parsed.errCode ?? null;
        errText = parsed.errText ?? errText;
      } catch {
        // not JSON — keep the raw text (never includes the token)
      }
      throw new MonobankError(res.status, errCode, `monobank ${path.split("?")[0]}: HTTP ${res.status} ${errCode ?? ""} ${errText}`.trim());
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  createInvoice(input: CreateInvoiceInput) {
    return this.call<{ invoiceId: string; pageUrl: string }>("POST", "/api/merchant/invoice/create", {
      amount: input.amount,
      ccy: 980,
      merchantPaymInfo: { reference: input.reference, destination: input.destination, ...(input.comment ? { comment: input.comment } : {}) },
      ...(input.redirectUrl ? { redirectUrl: input.redirectUrl } : {}),
      ...(input.webHookUrl ? { webHookUrl: input.webHookUrl } : {}),
      ...(input.validity ? { validity: input.validity } : {}),
      paymentType: "debit",
    });
  }

  invoiceStatus(invoiceId: string) {
    return this.call<MonoInvoiceStatus>("GET", `/api/merchant/invoice/status?invoiceId=${encodeURIComponent(invoiceId)}`);
  }

  async removeInvoice(invoiceId: string) {
    await this.call("POST", "/api/merchant/invoice/remove", { invoiceId });
  }

  async publicKey() {
    return (await this.call<{ key: string }>("GET", "/api/merchant/pubkey")).key;
  }
}

/** Official algorithm: SHA-256 ECDSA over the raw body; key = base64(PEM), signature = base64(DER). */
export function verifyMonobankSignature(rawBody: string | Buffer, xSignBase64: string, pubKeyBase64: string): boolean {
  try {
    const verifier = createVerify("SHA256");
    verifier.update(rawBody);
    verifier.end();
    return verifier.verify(Buffer.from(pubKeyBase64, "base64").toString("utf8"), Buffer.from(xSignBase64, "base64"));
  } catch {
    return false;
  }
}

let override: MonobankApi | null | undefined;

/** Tests only: replace the client (undefined restores the env-based one). */
export function setMonobankOverride(api: MonobankApi | null | undefined): void {
  override = api;
  cachedKey = null;
}

/** The acquiring client when MONOBANK_TOKEN is set; otherwise null («очікує налаштування»). */
export function getMonobank(): MonobankApi | null {
  if (override !== undefined) return override;
  const token = process.env.MONOBANK_TOKEN?.trim();
  return token ? new MonobankClient(token) : null;
}

let cachedKey: string | null = null;

/** Verifies a webhook; the public key is cached and fetched again once if it stopped matching (rotation). */
export async function verifyMonobankWebhook(api: MonobankApi, rawBody: string, xSign: string | null): Promise<boolean> {
  if (!xSign) return false;
  if (!cachedKey) cachedKey = await api.publicKey();
  if (verifyMonobankSignature(rawBody, xSign, cachedKey)) return true;
  const fresh = await api.publicKey();
  if (fresh === cachedKey) return false;
  cachedKey = fresh;
  return verifyMonobankSignature(rawBody, xSign, cachedKey);
}
