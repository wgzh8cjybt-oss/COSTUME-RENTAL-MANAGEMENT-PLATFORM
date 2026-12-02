import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as bookingRoute from "@/app/api/admin/bookings/[id]/route";
import { renderCard } from "@/bots/admin/card";
import { renderClientNotification } from "@/bots/client/render";
import { cancelBooking, changeBookingDates, changeBookingItems, changeBookingPrices } from "@/server/services/booking";
import { splitProportionally } from "@/server/services/booking/changes";
import { getAdminBooking } from "@/server/services/admin-queries";
import { recordPayment } from "@/server/services/ledger";
import { createStaffAccount, loginStaff } from "@/server/services/staff";
import {
  NOW, book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, makeStaff, pickupBooking, resetDb,
} from "./helpers";

const plain = (s: string) => s.replace(/\s/g, " ");

describe("splitting a deposit over the costumes (D-061)", () => {
  it("in proportion, exactly to the kopeck", () => {
    expect(splitProportionally(1000, [1, 1, 1])).toEqual([334, 333, 333]);
    expect(splitProportionally(300_001, [100_000, 100_000, 200_000])).toEqual([75_000, 75_000, 150_001]);
    expect(splitProportionally(5, [0, 0])).toEqual([3, 2]);
    expect(splitProportionally(0, [100, 200])).toEqual([0, 0]);
    expect(splitProportionally(10, [])).toEqual([]);
  });
});

describe("the owner changes the prices of an order (D-061)", () => {
  beforeEach(resetDb);

  async function setup() {
    const owner = await makeOwner();
    await configure(owner);
    const costume = await makeCostume(owner, { units: 2 }); // 800 ₴ per day, deposit 2 000 ₴
    const customer = await makeCustomer();
    const { bookingId } = await book(customer, pickupBooking(costume.variant())); // 2 days
    return { owner, costume, customer, bookingId };
  }

  it("lowers the rent: journal adjustment, amounts, snapshot, audit, customer notified; repeating changes nothing", async () => {
    const { owner, bookingId } = await setup();
    const res = await changeBookingPrices(owner, { bookingId, rentAmount: 120_000, reason: "знижка постійному клієнту" }, { now: NOW });
    expect(res).toMatchObject({ changed: true, rentAmount: 120_000, depositAmount: 200_000, totalDue: 320_000, rentDiff: -40_000 });

    const adj = await db().ledgerEntry.findFirstOrThrow({ where: { bookingId, type: "CHARGE_ADJUSTMENT" } });
    expect(adj.amount).toBe(-40_000);
    expect(adj.reason).toBe("price_changed: знижка постійному клієнту");
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ rentAmount: 120_000, discountAmount: 40_000, depositAmount: 200_000, totalDue: 320_000 });
    expect((b.pricingSnapshot as { manual: unknown }).manual).toMatchObject({ rentPerDay: 60_000, reason: "знижка постійному клієнту" });
    expect(await db().notification.count({ where: { bookingId, templateKey: "booking.prices_changed" } })).toBe(1);
    const audit = await db().auditLog.findFirstOrThrow({ where: { action: "booking.change_prices", success: true } });
    expect(audit.data).toMatchObject({ from: { rentAmount: 160_000 }, to: { rentAmount: 120_000 } });

    const again = await changeBookingPrices(owner, { bookingId, rentAmount: 120_000, reason: "повтор" }, { now: NOW });
    expect(again.changed).toBe(false);
    expect(await db().ledgerEntry.count({ where: { bookingId, type: "CHARGE_ADJUSTMENT" } })).toBe(1);
    expect(await db().notification.count({ where: { bookingId, templateKey: "booking.prices_changed" } })).toBe(1);
  });

  it("raising the rent after payment makes it partially paid; a new deposit is spread over the costumes", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const a = await makeCostume(owner, { units: 2, deposit: 100_000 });
    const c = await makeCostume(owner, { units: 1, deposit: 200_000 });
    const items = [{ variantId: a.variant(), quantity: 2 }, { variantId: c.variant(), quantity: 1 }];
    const { bookingId } = await book(await makeCustomer(), pickupBooking(a.variant(), { items }));
    let b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.depositAmount).toBe(400_000);
    await recordPayment(owner, { bookingId, amount: b.rentAmount, method: "CASH", idempotencyKey: "pay-rent-0001" });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).paymentStatus).toBe("PAID");

    await changeBookingPrices(owner, { bookingId, rentAmount: b.rentAmount + 10_000, depositAmount: 300_001, reason: "додали аксесуар" }, { now: NOW });
    b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ paymentStatus: "PARTIALLY_PAID", depositAmount: 300_001, discountAmount: 0 });
    const itemsNow = await db().bookingItem.findMany({ where: { bookingId, isActive: true }, include: { units: { where: { isActive: true } } } });
    const byProduct = Object.fromEntries(itemsNow.map((i) => [i.productId, i.depositAmount]));
    expect(byProduct).toEqual({ [a.product.id]: 150_000, [c.product.id]: 150_001 });
    expect(itemsNow.flatMap((i) => i.units).reduce((s, u) => s + u.depositAmount, 0)).toBe(300_001);
  });

  it("a date change keeps the agreed price per day and the deposit; a composition change prices from the catalog again", async () => {
    const { owner, costume, bookingId } = await setup();
    await changeBookingPrices(owner, { bookingId, rentAmount: 120_000, depositAmount: 150_000, reason: "домовились" }, { now: NOW });

    const moved = await changeBookingDates(owner, { bookingId, pickupAt: "2026-12-14T10:00", returnAt: "2026-12-17T10:00" }, { now: NOW });
    expect(moved).toMatchObject({ billableDays: 3, rentAmount: 180_000, rentDiff: 60_000 }); // 600 ₴ × 3
    let b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ depositAmount: 150_000, totalDue: 330_000 });
    expect((b.pricingSnapshot as { manual?: unknown }).manual).toMatchObject({ rentPerDay: 60_000, depositAmount: 150_000 });

    await changeBookingItems(owner, { bookingId, items: [{ variantId: costume.variant(), quantity: 1 }] }, { now: NOW });
    b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ rentAmount: 240_000, depositAmount: 200_000 }); // 800 ₴ × 3, catalog deposit
    expect((b.pricingSnapshot as { manual?: unknown }).manual).toBeUndefined();
  });

  it("finance permission, a reason and an open order are required", async () => {
    const { owner, customer, bookingId } = await setup();
    await expectDomainError(changeBookingPrices(await makeStaff(), { bookingId, rentAmount: 1, reason: "чужа знижка" }), "FORBIDDEN");
    await expectDomainError(changeBookingPrices(owner, { bookingId, rentAmount: 1, reason: "ок" }), "VALIDATION");
    await expectDomainError(changeBookingPrices(owner, { bookingId, reason: "нічого не змінюю" }), "VALIDATION");
    await expectDomainError(changeBookingPrices(owner, { bookingId, depositAmount: -1, reason: "мінус" }), "VALIDATION");
    await cancelBooking(customer, { bookingId, reason: "plans changed" }, { now: NOW });
    await expectDomainError(changeBookingPrices(owner, { bookingId, rentAmount: 1, reason: "після скасування" }), "INVALID_TRANSITION");
  });

  it("the customer's message and the owner's bot card show the new prices", async () => {
    const { owner, bookingId } = await setup();
    await changeBookingPrices(owner, { bookingId, rentAmount: 120_000, depositAmount: 143_650, reason: "знижка" }, { now: NOW });
    const n = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey: "booking.prices_changed" } });
    const msg = await renderClientNotification(db(), { templateKey: n.templateKey, payload: n.payload, bookingId, locale: "uk" });
    expect(plain(msg!.text)).toContain("Оренда: 1 200 ₴, завдаток: 1 436,50 ₴, разом: <b>2 636,50 ₴</b>");
    const card = plain(renderCard((await getAdminBooking(owner, bookingId))!));
    expect(card).toContain("Ціни змінено вручну: знижка");
  });
});

describe("panel: «Ціни замовлення» (D-061)", () => {
  const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
  const OWNER_ID = 830000001;
  const STAFF_ID = 830000002;
  const saved = { token: process.env.TELEGRAM_ADMIN_BOT_TOKEN, owner: process.env.OWNER_TELEGRAM_ID };
  const initData = (userId: number) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "T" }) });
    const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
    p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(ADMIN_TOKEN).digest()).update(dcs).digest("hex"));
    return p.toString();
  };
  const req = (path: string, userId: number, method = "GET", body?: unknown) =>
    new Request(`http://localhost${path}`, {
      method,
      headers: { authorization: `tma ${initData(userId)}`, ...(body ? { "content-type": "application/json" } : {}) },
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

  it("the owner changes the order's prices from its card; staff without finance cannot", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const acc = await createStaffAccount(owner, { name: "Ірина", role: "STAFF" });
    await loginStaff(BigInt(STAFF_ID), acc.login, acc.password!);
    const costume = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(costume.variant()));
    const path = `/api/admin/bookings/${bookingId}`;

    const card = await (await bookingRoute.GET(req(path, OWNER_ID), ctx(bookingId))).json();
    expect(card.actions).toMatchObject({ prices: true, manualPrices: null });
    const res = await bookingRoute.POST(req(path, OWNER_ID, "POST", { type: "prices", rentAmount: 150_000, depositAmount: 180_050, reason: "знижка 100 грн" }), ctx(bookingId));
    expect(res.status).toBe(200);
    const fresh = await res.json();
    expect(fresh.booking).toMatchObject({ rentAmount: 150_000, depositAmount: 180_050 });
    expect(fresh.actions.manualPrices).toMatchObject({ reason: "знижка 100 грн" });

    const staffCard = await (await bookingRoute.GET(req(path, STAFF_ID), ctx(bookingId))).json();
    expect(staffCard.actions.prices).toBe(false);
    const denied = await bookingRoute.POST(req(path, STAFF_ID, "POST", { type: "prices", rentAmount: 1, reason: "спроба" }), ctx(bookingId));
    expect(denied.status).toBe(403);
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).rentAmount).toBe(150_000);
  });
});
