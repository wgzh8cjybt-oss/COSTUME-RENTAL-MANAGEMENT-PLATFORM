import { createHmac, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as payRoute from "@/app/api/me/bookings/[id]/pay/route";
import * as webhookRoute from "@/app/api/payments/monobank/webhook/route";
import * as publicSettings from "@/app/api/storefront/settings/route";
import {
  MonobankClient, MonobankError, setMonobankOverride, verifyMonobankSignature,
  type CreateInvoiceInput, type MonobankApi, type MonoInvoiceStatus,
} from "@/server/integrations/monobank";
import { cancelBooking } from "@/server/services/booking";
import { updateProduct } from "@/server/services/catalog";
import { applyCardPaymentStatus, handleMonobankWebhook, reconcileCardPayments, startCardPayment } from "@/server/services/payments";
import { getMyBooking } from "@/server/services/storefront";
import { NOW, book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, pickupBooking, resetDb } from "./helpers";

/** The official sample from api.monobank.ua/docs/acquiring.html («Приклади верифікації підпису webhook»). */
const OFFICIAL = {
  pubKey: "LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUZrd0V3WUhLb1pJemowQ0FRWUlLb1pJemowREFRY0RRZ0FFQUc1LzZ3NnZubGJZb0ZmRHlYWE4vS29CbVVjTgo3NWJSUWg4MFBhaEdldnJoanFCQnI3OXNSS0JSbnpHODFUZVQ5OEFOakU1c0R3RmZ5Znhub0ZJcmZBPT0KLS0tLS1FTkQgUFVCTElDIEtFWS0tLS0tCg==",
  xSign: "MEUCIQC/mVKhi8FKoayul2Mim3E2oaIOCNJk5dEXxTqbkeJSOQIgOM0hsW0qcP2H8iXy1aQYpmY0SJWEaWur7nQXlKDCFxA=",
  body: JSON.stringify({
    invoiceId: "p2_9ZgpZVsl3", status: "created", failureReason: "string", amount: 4200, ccy: 980, finalAmount: 4200,
    createdDate: "2019-08-24T14:15:22Z", modifiedDate: "2019-08-24T14:15:22Z", reference: "84d0070ee4e44667b31371d8f8813947",
    cancelList: [{
      status: "processing", amount: 4200, ccy: 980, createdDate: "2019-08-24T14:15:22Z", modifiedDate: "2019-08-24T14:15:22Z",
      approvalCode: "662476", rrn: "060189181768", extRef: "635ace02599849e981b2cd7a65f417fe",
    }],
  }, null, 2),
};

describe("monobank: official signature algorithm and API client (D-064)", () => {
  it("verifies the official sample; a changed body or another key fails", () => {
    expect(verifyMonobankSignature(OFFICIAL.body, OFFICIAL.xSign, OFFICIAL.pubKey)).toBe(true);
    expect(verifyMonobankSignature(OFFICIAL.body.replace("4200", "4201"), OFFICIAL.xSign, OFFICIAL.pubKey)).toBe(false);
    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(verifyMonobankSignature(OFFICIAL.body, OFFICIAL.xSign, Buffer.from(other).toString("base64"))).toBe(false);
    expect(verifyMonobankSignature(OFFICIAL.body, "not-base64!", OFFICIAL.pubKey)).toBe(false);
  });

  it("sends X-Token and the documented body; errors carry errCode, never the token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/invoice/create")) return new Response(JSON.stringify({ invoiceId: "inv-1", pageUrl: "https://pay.mbnk.biz/inv-1" }), { status: 200 });
      return new Response(JSON.stringify({ errCode: "FORBIDDEN", errText: "forbidden" }), { status: 403 });
    }) as unknown as typeof fetch;
    const client = new MonobankClient("secret-token-123", fake);
    const res = await client.createInvoice({ amount: 40_000, reference: "R-1", destination: "Оренда", webHookUrl: "https://x/wh", validity: 3600 });
    expect(res).toEqual({ invoiceId: "inv-1", pageUrl: "https://pay.mbnk.biz/inv-1" });
    expect(calls[0]!.url).toBe("https://api.monobank.ua/api/merchant/invoice/create");
    expect((calls[0]!.init.headers as Record<string, string>)["X-Token"]).toBe("secret-token-123");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      amount: 40_000, ccy: 980, merchantPaymInfo: { reference: "R-1", destination: "Оренда" }, webHookUrl: "https://x/wh", validity: 3600, paymentType: "debit",
    });
    const err = await client.invoiceStatus("inv-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MonobankError);
    expect(err).toMatchObject({ status: 403, errCode: "FORBIDDEN" });
    expect(String((err as Error).message)).not.toContain("secret-token-123");
  });
});

/** In-memory acquiring with our own key pair: invoices, statuses and signed webhooks. */
function fakeMonobank() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const created: CreateInvoiceInput[] = [];
  const statuses = new Map<string, MonoInvoiceStatus>();
  const removed: string[] = [];
  const api: MonobankApi = {
    async createInvoice(input) {
      created.push(input);
      const invoiceId = `inv-${created.length}-${randomUUID().slice(0, 6)}`;
      statuses.set(invoiceId, { invoiceId, status: "created", amount: input.amount, ccy: 980, reference: input.reference });
      return { invoiceId, pageUrl: `https://pay.mbnk.biz/${invoiceId}` };
    },
    async invoiceStatus(id) {
      return statuses.get(id)!;
    },
    async removeInvoice(id) {
      removed.push(id);
    },
    async publicKey() {
      return Buffer.from(pem).toString("base64");
    },
  };
  const sign = (body: string) => createSign("SHA256").update(body).sign(privateKey).toString("base64");
  const event = (invoiceId: string, status: MonoInvoiceStatus["status"], modifiedDate: string) => {
    const st = { ...statuses.get(invoiceId)!, status, modifiedDate };
    statuses.set(invoiceId, st);
    const body = JSON.stringify(st);
    return { body, xSign: sign(body) };
  };
  return { api, created, removed, statuses, event, sign };
}

describe("card payments in the Mini App (D-064)", () => {
  const saved = { base: process.env.APP_BASE_URL };
  let mono: ReturnType<typeof fakeMonobank>;

  beforeEach(async () => {
    await resetDb();
    process.env.APP_BASE_URL = "https://app.example.com";
    mono = fakeMonobank();
    setMonobankOverride(mono.api);
  });
  afterEach(() => {
    setMonobankOverride(undefined);
    if (saved.base === undefined) delete process.env.APP_BASE_URL;
    else process.env.APP_BASE_URL = saved.base;
  });

  /** Rent 300 ₴, deposit 1 500 ₴, «завдаток» 400 ₴ (the owner's example). */
  async function setup() {
    const owner = await makeOwner();
    await configure(owner);
    const costume = await makeCostume(owner, { dayPrice: 15_000, deposit: 150_000 });
    await updateProduct(owner, { productId: costume.product.id, patch: { prepayment: 40_000 } });
    const customer = await makeCustomer();
    const { bookingId } = await book(customer, pickupBooking(costume.variant()));
    return { owner, customer, bookingId };
  }

  it("honest «очікує налаштування»: no token or no public address → no card payment", async () => {
    const { customer, bookingId } = await setup();
    setMonobankOverride(null);
    await expectDomainError(startCardPayment(customer, { bookingId }), "NOT_CONFIGURED");
    expect((await getMyBooking(customer.customerId, bookingId)).cardPayment).toBeNull();
    expect((await (await publicSettings.GET(new Request("http://localhost/api/storefront/settings"))).json()).settings.payments).toEqual({ card: false });
    setMonobankOverride(mono.api);
    delete process.env.APP_BASE_URL;
    await expectDomainError(startCardPayment(customer, { bookingId }), "NOT_CONFIGURED");
  });

  it("invoice for the «завдаток» due, reused while fresh; only the owner of the order may pay", async () => {
    const { customer, bookingId } = await setup();
    expect((await getMyBooking(customer.customerId, bookingId)).cardPayment).toEqual({ purpose: "PREPAYMENT", amount: 40_000 });
    const first = await startCardPayment(customer, { bookingId }, { now: new Date() });
    expect(first).toMatchObject({ amount: 40_000, purpose: "PREPAYMENT", reused: false });
    expect(mono.created[0]).toMatchObject({ amount: 40_000, webHookUrl: "https://app.example.com/api/payments/monobank/webhook", validity: 3600 });
    expect(mono.created[0]!.destination).toContain("передоплата");
    const again = await startCardPayment(customer, { bookingId }, { now: new Date() });
    expect(again).toMatchObject({ pageUrl: first.pageUrl, reused: true });
    expect(mono.created).toHaveLength(1);
    await expectDomainError(startCardPayment(await makeCustomer(), { bookingId }), "NOT_FOUND");
  });

  it("signed «success» posts 300 ₴ rent + 100 ₴ deposit once; repeats, stale and bad signatures change nothing", async () => {
    const { customer, bookingId } = await setup();
    await startCardPayment(customer, { bookingId });
    const intent = await db().paymentIntent.findFirstOrThrow({ where: { bookingId } });

    const ok = mono.event(intent.invoiceId, "success", "2026-12-01T10:00:00Z");
    expect(await handleMonobankWebhook(ok.body, ok.xSign)).toMatchObject({ applied: true, recorded: true });
    expect(await handleMonobankWebhook(ok.body, ok.xSign)).toMatchObject({ applied: true, recorded: false });
    const entries = await db().ledgerEntry.findMany({ where: { bookingId, type: { in: ["PAYMENT", "DEPOSIT_RECEIVED"] } } });
    expect(entries.map((e) => [e.type, e.amount, e.method]).sort()).toEqual([["DEPOSIT_RECEIVED", 10_000, "ONLINE_CARD"], ["PAYMENT", 30_000, "ONLINE_CARD"]]);
    expect(await db().paymentIntent.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ status: "success" });
    expect(await db().notification.count({ where: { bookingId, templateKey: "payment.confirmed" } })).toBe(1);
    expect(await db().notification.count({ where: { bookingId, templateKey: "admin.online_payment" } })).toBeGreaterThan(0);

    const stale = mono.event(intent.invoiceId, "processing", "2026-12-01T09:59:00Z");
    expect(await handleMonobankWebhook(stale.body, stale.xSign)).toMatchObject({ applied: false, reason: "stale" });
    expect((await db().paymentIntent.findUniqueOrThrow({ where: { id: intent.id } })).status).toBe("success");
    await expectDomainError(handleMonobankWebhook(ok.body.replace("success", "failure"), ok.xSign), "UNAUTHENTICATED");
    await expectDomainError(handleMonobankWebhook(ok.body, null), "UNAUTHENTICATED");

    // Next: the rest of the order — deposit 1 500 − 100 already received.
    expect((await getMyBooking(customer.customerId, bookingId)).cardPayment).toEqual({ purpose: "BALANCE", amount: 140_000 });
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.paymentStatus).toBe("PAID");
  });

  it("a lost webhook is caught by the reconciliation; money for a cancelled order is still recorded", async () => {
    const { customer, bookingId } = await setup();
    await startCardPayment(customer, { bookingId });
    const intent = await db().paymentIntent.findFirstOrThrow({ where: { bookingId } });
    await cancelBooking(customer, { bookingId, reason: "plans changed" }, { now: NOW });
    mono.statuses.set(intent.invoiceId, { ...mono.statuses.get(intent.invoiceId)!, status: "success", modifiedDate: "2026-12-01T10:00:00Z" });
    await db().$executeRaw`UPDATE "PaymentIntent" SET "updatedAt" = now() - interval '10 minutes' WHERE id = ${intent.id}::uuid`;
    expect(await reconcileCardPayments(new Date())).toBe(1);
    // The order was cancelled (rent charge reversed): all 400 ₴ are held for the owner to refund.
    const card = await db().ledgerEntry.findMany({ where: { bookingId, method: "ONLINE_CARD" } });
    expect(card.map((e) => [e.type, e.amount])).toEqual([["DEPOSIT_RECEIVED", 40_000]]);
    expect(await reconcileCardPayments(new Date())).toBe(0); // final status: not asked again
    expect((await applyCardPaymentStatus({ invoiceId: "unknown", status: "success", amount: 1, ccy: 980 }, "webhook")).applied).toBe(false);
  });

  it("routes: the customer gets the payment page; the webhook needs a valid signature", async () => {
    const TOKEN = "123456:TEST-token-for-pay-route";
    const savedToken = process.env.TELEGRAM_CLIENT_BOT_TOKEN;
    process.env.TELEGRAM_CLIENT_BOT_TOKEN = TOKEN;
    try {
      const owner = await makeOwner();
      await configure(owner);
      const costume = await makeCostume(owner, { dayPrice: 15_000, deposit: 150_000 });
      await updateProduct(owner, { productId: costume.product.id, patch: { prepayment: 40_000 } });
      const user = { id: 777000222, first_name: "Олена" };
      const customer = await db().customer.create({ data: { telegramId: BigInt(user.id), firstName: "Олена" } });
      const { bookingId } = await book({ type: "CUSTOMER", customerId: customer.id }, pickupBooking(costume.variant()));
      const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user) });
      const dcs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
      params.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(TOKEN).digest()).update(dcs).digest("hex"));
      const res = await payRoute.POST(
        new Request(`http://localhost/api/me/bookings/${bookingId}/pay`, { method: "POST", headers: { authorization: `tma ${params}`, "x-forwarded-for": randomUUID() } }),
        { params: Promise.resolve({ id: bookingId }) },
      );
      expect(res.status).toBe(200);
      expect((await res.json()).pageUrl).toMatch(/^https:\/\/pay\.mbnk\.biz\//);

      const intent = await db().paymentIntent.findFirstOrThrow({ where: { bookingId } });
      const ev = mono.event(intent.invoiceId, "success", "2026-12-01T10:00:00Z");
      const hook = (body: string, sign: string) =>
        webhookRoute.POST(new Request("http://localhost/api/payments/monobank/webhook", { method: "POST", headers: { "x-sign": sign }, body }));
      expect((await hook(ev.body, "bad")).status).toBe(401);
      expect((await hook(ev.body, ev.xSign)).status).toBe(200);
      const unknown = JSON.stringify({ invoiceId: "nope", status: "success", amount: 1, ccy: 980 });
      expect((await (await hook(unknown, mono.sign(unknown))).json())).toEqual({ ok: true, applied: false });
    } finally {
      if (savedToken === undefined) delete process.env.TELEGRAM_CLIENT_BOT_TOKEN;
      else process.env.TELEGRAM_CLIENT_BOT_TOKEN = savedToken;
    }
  });
});
