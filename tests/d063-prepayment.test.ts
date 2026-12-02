import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as bookingRoute from "@/app/api/admin/bookings/[id]/route";
import { renderCard } from "@/bots/admin/card";
import { renderClientNotification } from "@/bots/client/render";
import { cancelBooking, changeBookingDates, changeBookingItems, changeBookingPrices, checkAvailability } from "@/server/services/booking";
import { updateProduct } from "@/server/services/catalog";
import { getProductForAdmin, listProductsForAdmin } from "@/server/services/catalog-admin";
import { getAdminBooking } from "@/server/services/admin-queries";
import { prepaymentDue, recordPrepayment } from "@/server/services/ledger";
import { buildQuote } from "@/server/services/pricing";
import { settingsSchema } from "@/server/services/settings";
import { getProductBySlug } from "@/server/services/storefront";
import {
  NOW, book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, makeStaff, pickupBooking, resetDb,
} from "./helpers";

const plain = (s: string) => s.replace(/\s/g, " ");

describe("«Завдаток» in the quote (D-063)", () => {
  const rental = settingsSchema.parse({}).rental;
  it("Σ prepayment × pieces, independent of rent and deposit, never above the total", () => {
    const unit = { dayPrice: 15_000, extraDayPrice: null, deposit: 150_000, prepayment: 40_000 };
    const q = buildQuote({ days: 2, units: [unit, unit], rental, deliveryAmount: 0 });
    expect(q).toMatchObject({ rentAmount: 60_000, depositAmount: 300_000, totalDue: 360_000, prepaymentAmount: 80_000 });
    const cheap = buildQuote({ days: 1, units: [{ dayPrice: 10_000, extraDayPrice: null, deposit: 0, prepayment: 40_000 }], rental, deliveryAmount: 0 });
    expect(cheap.prepaymentAmount).toBe(10_000); // capped at the total
    expect(buildQuote({ days: 1, units: [{ dayPrice: 10_000, extraDayPrice: null, deposit: 0 }], rental, deliveryAmount: 0 }).prepaymentAmount).toBe(0);
  });
});

describe("«Завдаток» per costume and in orders (D-063)", () => {
  beforeEach(resetDb);

  /** The owner's example: rent 300 ₴ for the order, «завдаток» 400 ₴, deposit 1 500 ₴. */
  async function setup(pieces = 1) {
    const owner = await makeOwner();
    await configure(owner);
    const costume = await makeCostume(owner, { units: 2, dayPrice: 15_000, deposit: 150_000 });
    await updateProduct(owner, { productId: costume.product.id, patch: { prepayment: 40_000 } });
    const customer = await makeCustomer();
    const { bookingId } = await book(customer, pickupBooking(costume.variant(), { items: [{ variantId: costume.variant(), quantity: pieces }] }));
    return { owner, costume, customer, bookingId };
  }

  it("the owner sets it per costume; the costume card and the catalog show it; checked and owner only", async () => {
    const owner = await makeOwner();
    const { product } = await makeCostume(owner, { dayPrice: 30_000, deposit: 150_000 });
    await updateProduct(owner, { productId: product.id, patch: { prepayment: 40_000 } });
    expect((await getProductForAdmin(owner, product.id)).prepayment).toBe(40_000);
    expect((await listProductsForAdmin(owner)).find((p) => p.id === product.id)).toMatchObject({ dayPrice: 30_000, deposit: 150_000, prepayment: 40_000 });
    expect((await getProductBySlug(product.slug))?.prepayment).toBe(40_000);
    await expectDomainError(updateProduct(owner, { productId: product.id, patch: { prepayment: -1 } }), "VALIDATION");
    await expectDomainError(updateProduct(await makeStaff(), { productId: product.id, patch: { prepayment: 1 } }), "FORBIDDEN");
  });

  it("the cart estimate and the booking carry it; the customer's confirmation names it", async () => {
    const { costume, bookingId } = await setup();
    const check = await checkAvailability(
      { items: [{ variantId: costume.variant(), quantity: 2 }], deliveryMethod: "PICKUP", pickupAt: "2026-12-10T10:00", returnAt: "2026-12-12T10:00" },
      { now: NOW },
    );
    expect(check.estimate.prepaymentAmount).toBe(80_000);
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ rentAmount: 30_000, depositAmount: 150_000, prepaymentAmount: 40_000, totalDue: 180_000 });
    expect((b.pricingSnapshot as { prepaymentAmount: number }).prepaymentAmount).toBe(40_000);
    const n = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey: "booking.confirmed" } });
    const msg = await renderClientNotification(db(), { templateKey: n.templateKey, payload: n.payload, bookingId, locale: "uk" });
    expect(plain(msg!.text)).toContain("💰 Передоплата: <b>400 ₴</b> — сплачується при замовленні, решта — при отриманні.");
  });

  it("«Завдаток отримано»: 400 ₴ → 300 ₴ rent + 100 ₴ deposit; once; the cards show it", async () => {
    const { owner, bookingId } = await setup();
    let card = plain(renderCard((await getAdminBooking(owner, bookingId))!));
    expect(card).toContain("💰 Передоплата 400 ₴ · очікуємо 400 ₴");

    const res = await recordPrepayment(owner, { bookingId, amount: 40_000, method: "CARD_TRANSFER", idempotencyKey: "prepay-0001" });
    expect(res).toMatchObject({ replayed: false, rentPart: 30_000, depositPart: 10_000 });
    const entries = await db().ledgerEntry.findMany({ where: { bookingId }, orderBy: { createdAt: "asc" } });
    expect(entries.filter((e) => e.type === "PAYMENT").map((e) => e.amount)).toEqual([30_000]);
    expect(entries.filter((e) => e.type === "DEPOSIT_RECEIVED").map((e) => e.amount)).toEqual([10_000]);
    const again = await recordPrepayment(owner, { bookingId, amount: 40_000, method: "CARD_TRANSFER", idempotencyKey: "prepay-0001" });
    expect(again).toMatchObject({ replayed: true, rentPart: 30_000, depositPart: 10_000 });
    expect(await db().ledgerEntry.count({ where: { bookingId, type: { in: ["PAYMENT", "DEPOSIT_RECEIVED"] } } })).toBe(2);
    expect(await db().notification.count({ where: { bookingId, templateKey: "payment.confirmed" } })).toBe(1);

    const data = (await getAdminBooking(owner, bookingId))!;
    expect(data.booking.paymentStatus).toBe("PAID");
    expect(prepaymentDue(data.booking.prepaymentAmount, data.balances)).toBe(0);
    card = plain(renderCard(data));
    expect(card).toContain("💰 Передоплата 400 ₴ · отримано ✅");
  });

  it("dates keep it, a new composition recalculates it, the owner can change it in the order", async () => {
    const { owner, costume, bookingId } = await setup();
    await changeBookingDates(owner, { bookingId, pickupAt: "2026-12-14T10:00", returnAt: "2026-12-17T10:00" }, { now: NOW });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).prepaymentAmount).toBe(40_000);
    await changeBookingItems(owner, { bookingId, items: [{ variantId: costume.variant(), quantity: 2 }] }, { now: NOW });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).prepaymentAmount).toBe(80_000);
    const res = await changeBookingPrices(owner, { bookingId, prepaymentAmount: 50_000, reason: "домовились на 500" }, { now: NOW });
    expect(res).toMatchObject({ changed: true, prepaymentAmount: 50_000 });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).prepaymentAmount).toBe(50_000);
  });

  it("a part of it is shown as still due; a cancelled order takes no more money", async () => {
    const { owner, customer, bookingId } = await setup();
    await recordPrepayment(owner, { bookingId, amount: 10_000, method: "CASH", idempotencyKey: "prepay-part-1" });
    const data = (await getAdminBooking(owner, bookingId))!;
    expect(prepaymentDue(data.booking.prepaymentAmount, data.balances)).toBe(30_000);
    await cancelBooking(customer, { bookingId, reason: "plans changed" }, { now: NOW });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("CANCELLED");
    await expectDomainError(recordPrepayment(owner, { bookingId, amount: 1_000, method: "CASH", idempotencyKey: "prepay-late-1" }), "CONFLICT");
  });

  it("with the prepayment policy on, the unpaid hold ends with the first money received (D-029)", async () => {
    const owner = await makeOwner();
    await configure(owner, { prepayment: { enabled: true, holdMinutes: 120 } });
    const costume = await makeCostume(owner, { dayPrice: 15_000, deposit: 150_000 });
    await updateProduct(owner, { productId: costume.product.id, patch: { prepayment: 40_000 } });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(costume.variant()));
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).holdExpiresAt).not.toBeNull();
    await recordPrepayment(owner, { bookingId, amount: 40_000, method: "CASH", idempotencyKey: "prepay-hold-1" });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).holdExpiresAt).toBeNull();
  });
});

describe("panel: «Завдаток отримано» (D-063)", () => {
  const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
  const OWNER_ID = 840000001;
  const saved = { token: process.env.TELEGRAM_ADMIN_BOT_TOKEN, owner: process.env.OWNER_TELEGRAM_ID };
  const initData = (userId: number) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "T" }) });
    const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
    p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(ADMIN_TOKEN).digest()).update(dcs).digest("hex"));
    return p.toString();
  };
  const req = (path: string, method = "GET", body?: unknown) =>
    new Request(`http://localhost${path}`, {
      method,
      headers: { authorization: `tma ${initData(OWNER_ID)}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

  beforeEach(async () => {
    await resetDb();
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = ADMIN_TOKEN;
    process.env.OWNER_TELEGRAM_ID = String(OWNER_ID);
  });
  afterEach(() => {
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = saved.token;
    process.env.OWNER_TELEGRAM_ID = saved.owner;
    if (saved.token === undefined) delete process.env.TELEGRAM_ADMIN_BOT_TOKEN;
    if (saved.owner === undefined) delete process.env.OWNER_TELEGRAM_ID;
  });

  it("the order card suggests the «завдаток» due and records it", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const costume = await makeCostume(owner, { dayPrice: 15_000, deposit: 150_000 });
    await updateProduct(owner, { productId: costume.product.id, patch: { prepayment: 40_000 } });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(costume.variant()));
    const path = `/api/admin/bookings/${bookingId}`;
    const card = await (await bookingRoute.GET(req(path), ctx(bookingId))).json();
    expect(card.booking.prepaymentAmount).toBe(40_000);
    expect(card.actions.suggested.prepayment).toBe(40_000);
    const res = await bookingRoute.POST(req(path, "POST", { type: "prepayment", amount: 40_000, method: "CASH", idempotencyKey: "panel-prepay-1" }), ctx(bookingId));
    expect(res.status).toBe(200);
    const fresh = await res.json();
    expect(fresh.actions.suggested).toMatchObject({ prepayment: 0, payment: 0, deposit: 140_000 });
  });
});
