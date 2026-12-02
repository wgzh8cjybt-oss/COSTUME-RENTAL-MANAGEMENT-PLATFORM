import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as checkoutRoute from "@/app/api/me/checkout/route";
import * as purchaseRoute from "@/app/api/storefront/purchase/route";
import { cardButtons, renderCard } from "@/bots/admin/card";
import { getAdminBooking } from "@/server/services/admin-queries";
import { getPanelBooking } from "@/server/services/admin-panel";
import { dailyFreeUnits } from "@/server/services/availability";
import {
  cancelBooking, changeBookingDates, changeBookingPrices, checkout, checkPurchase, expireUnpaidHolds, markOverdueBookings, transitionBooking,
  type CheckoutInput,
} from "@/server/services/booking";
import { updateProduct } from "@/server/services/catalog";
import { addWaybill } from "@/server/services/delivery";
import { computeBalances, recordPayment } from "@/server/services/ledger";
import { cardPaymentDue } from "@/server/services/payments";
import { getProductBySlug, listProducts } from "@/server/services/storefront";
import { book, configure, db, expectDomainError, hoursAfter, makeCostume, makeCustomer, makeOwner, NOW, pickupBooking, resetDb } from "./helpers";

/** Buying costumes (D-066, owner 30.11.2026): any unit can be sold; rent and buy in one cart; no returns. */

const SALE_PRICE = 300_000;
const contacts = { contactName: "Олена Шевченко", contactPhone: "0671234567" };
const np = { recipientName: "Олена Шевченко", recipientPhone: "0671234567", city: "Київ", warehouse: "Відділення №1" };

async function setup(opts: { units?: number; salePrice?: number | null } = {}) {
  const owner = await makeOwner();
  await configure(owner);
  const costume = await makeCostume(owner, { units: opts.units ?? 1 });
  if (opts.salePrice !== null) {
    await updateProduct(owner, { productId: costume.product.id, patch: { salePrice: opts.salePrice ?? SALE_PRICE } });
  }
  const customer = await makeCustomer();
  return { owner, costume, customer };
}

function buy(variantId: string, extra: Partial<CheckoutInput> = {}): CheckoutInput {
  return {
    idempotencyKey: randomUUID(), deliveryMethod: "PICKUP", handoverAt: "2026-12-05T10:00",
    purchaseItems: [{ variantId, quantity: 1 }], ...contacts, ...extra,
  };
}

const unitsOf = async (bookingId: string) =>
  db().bookingItemUnit.findMany({ where: { bookingItem: { bookingId } }, include: { unit: true, allocations: true } });

describe("buying a costume (D-066)", () => {
  beforeEach(resetDb);

  it("no sale price = rent only; the owner sets it in the panel and the costume shows «Купити»", async () => {
    const { owner, costume, customer } = await setup({ salePrice: null });
    expect((await checkPurchase({ items: [{ variantId: costume.variant(), quantity: 1 }] }, { now: NOW })).lines[0]).toMatchObject({ salePrice: null, available: 0 });
    await expectDomainError(checkout(customer, buy(costume.variant()), { now: NOW }), "NOT_FOR_SALE");

    await updateProduct(owner, { productId: costume.product.id, patch: { salePrice: 123_450 } });
    expect((await getProductBySlug(costume.product.slug)).salePrice).toBe(123_450);
    expect((await listProducts({})).find((p) => p.id === costume.product.id)?.salePrice).toBe(123_450);
    const check = await checkPurchase({ items: [{ variantId: costume.variant(), quantity: 1 }] }, { now: NOW });
    expect(check).toMatchObject({ available: true, saleAmount: 123_450 });
    await expect(updateProduct(owner, { productId: costume.product.id, patch: { salePrice: 0 } })).rejects.toThrow();
    await updateProduct(owner, { productId: costume.product.id, patch: { salePrice: null } }); // back to rent only
    expect((await getProductBySlug(costume.product.slug)).salePrice).toBeNull();
  });

  it("a purchase takes the unit for good at once; nobody can rent it; handing it over makes it SOLD", async () => {
    const { owner, costume, customer } = await setup();
    const res = await checkout(customer, buy(costume.variant()), { now: NOW });
    expect(res.orders).toHaveLength(1);
    expect(res.orders[0]).toMatchObject({ kind: "SALE" });
    expect(res.orders[0]!.number).toMatch(/^S-2026-\d{6}$/);
    const id = res.orders[0]!.bookingId;
    const b = await db().booking.findUniqueOrThrow({ where: { id }, include: { delivery: true } });
    expect(b).toMatchObject({
      kind: "SALE", status: "RESERVED", saleAmount: SALE_PRICE, totalDue: SALE_PRICE, rentAmount: 0, depositAmount: 0, prepaymentAmount: 0,
      billableDays: 0, returnAt: null, returnDeadline: null, deliveryMethod: "PICKUP",
    });
    expect(b.pickupAt?.toISOString()).toBe("2026-12-05T08:00:00.000Z"); // 10:00 Kyiv
    const [slot] = await unitsOf(id);
    expect(slot).toMatchObject({ salePrice: SALE_PRICE, rentAmount: 0, depositAmount: 0 });
    expect(slot!.allocations[0]).toMatchObject({ active: true, endsAt: null, startsAt: NOW });

    const entries = await db().ledgerEntry.findMany({ where: { bookingId: id } });
    expect(entries.map((e) => [e.type, e.amount])).toEqual([["SALE_CHARGE", SALE_PRICE]]);
    expect(computeBalances(entries)).toMatchObject({ charged: SALE_PRICE, saleCharged: SALE_PRICE, rentCharged: 0 });
    expect(await db().notification.findMany({ where: { bookingId: id }, select: { templateKey: true } })).toEqual(
      expect.arrayContaining([{ templateKey: "sale.confirmed" }, { templateKey: "admin.new_sale" }]),
    );

    // The only unit is sold: no rental can take it, at any date.
    await expectDomainError(book(await makeCustomer(), pickupBooking(costume.variant())), "UNAVAILABLE");
    await expectDomainError(book(await makeCustomer(), pickupBooking(costume.variant(), { pickupAt: "2027-06-01T10:00", returnAt: "2027-06-03T10:00" })), "UNAVAILABLE");

    await expectDomainError(transitionBooking(owner, { bookingId: id, to: "RENTAL_ACTIVE" }), "INVALID_TRANSITION");
    await transitionBooking(owner, { bookingId: id, to: "PREPARING" });
    await transitionBooking(owner, { bookingId: id, to: "READY_TO_SHIP" });
    await expectDomainError(transitionBooking(owner, { bookingId: id, to: "SHIPPED_TO_CUSTOMER" }), "INVALID_TRANSITION"); // pickup
    await transitionBooking(owner, { bookingId: id, to: "COMPLETED" });
    const done = await db().booking.findUniqueOrThrow({ where: { id }, include: { delivery: true } });
    expect(done.status).toBe("COMPLETED");
    expect(done.completedAt).not.toBeNull();
    expect(done.delivery?.status).toBe("HANDED_OVER");
    expect((await unitsOf(id))[0]!.unit.state).toBe("SOLD");
    expect(await db().notification.count({ where: { bookingId: id, templateKey: "sale.completed" } })).toBe(1);
    const free = await dailyFreeUnits(db(), { variantId: costume.variant(), isInflatable: false, from: "2027-01-10", to: "2027-01-10" });
    expect(free[0]!.free).toBe(0);
  });

  it("a unit with a rental ahead is never sold (bookings stay safe); another unit is taken; none left — UNAVAILABLE", async () => {
    const { costume, customer } = await setup({ units: 2 });
    const rental = await book(await makeCustomer(), pickupBooking(costume.variant()));
    const rentedUnit = (await unitsOf(rental.bookingId))[0]!.unitId;

    const first = await checkout(customer, buy(costume.variant()), { now: NOW });
    const soldUnit = (await unitsOf(first.orders[0]!.bookingId))[0]!.unitId;
    expect(soldUnit).not.toBe(rentedUnit);

    expect(await checkPurchase({ items: [{ variantId: costume.variant(), quantity: 1 }] }, { now: NOW })).toMatchObject({ available: false });
    const err = await expectDomainError(checkout(customer, buy(costume.variant()), { now: NOW }), "UNAVAILABLE");
    expect(err.details).toMatchObject({ purchaseLines: [{ variantId: costume.variant(), requested: 1, available: 0 }] });

    // When the rental is cancelled, its unit can be sold.
    await cancelBooking(await makeOwner(), { bookingId: rental.bookingId, reason: "передумали" });
    expect(await checkPurchase({ items: [{ variantId: costume.variant(), quantity: 1 }] }, { now: NOW })).toMatchObject({ available: true });
  });

  it("one cart, two orders: rental + purchase together (handed over together), both or neither, replay returns the same", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const rentMe = await makeCostume(owner, { units: 1 });
    const buyMe = await makeCostume(owner, { units: 1 });
    await updateProduct(owner, { productId: buyMe.product.id, patch: { salePrice: SALE_PRICE } });
    const customer = await makeCustomer();
    const input: CheckoutInput = {
      idempotencyKey: randomUUID(), deliveryMethod: "PICKUP", pickupAt: "2026-12-10T10:00", returnAt: "2026-12-12T10:00",
      rentalItems: [{ variantId: rentMe.variant(), quantity: 1 }], purchaseItems: [{ variantId: buyMe.variant(), quantity: 1 }], ...contacts,
    };
    const res = await checkout(customer, input, { now: NOW });
    expect(res.orders.map((o) => o.kind)).toEqual(["RENTAL", "SALE"]);
    expect(res.orders[0]!.number).toMatch(/^R-/);
    const [rental, sale] = await Promise.all(res.orders.map((o) => db().booking.findUniqueOrThrow({ where: { id: o.bookingId } })));
    expect(rental!.checkoutGroupId).toBeTruthy();
    expect(sale!.checkoutGroupId).toBe(rental!.checkoutGroupId);
    expect(sale!.pickupAt?.toISOString()).toBe(rental!.pickupAt?.toISOString()); // handed over together
    expect((await getAdminBooking(owner, sale!.id))!.linked).toEqual([expect.objectContaining({ number: rental!.number, kind: "RENTAL" })]);

    const again = await checkout(customer, input, { now: NOW });
    expect(again).toMatchObject({ replayed: true, orders: res.orders });
    expect(await db().booking.count()).toBe(2);

    // Both or neither: the purchase cannot be made (sold) → the rental is not created either.
    const before = await db().booking.count();
    await expectDomainError(
      checkout(customer, { ...input, idempotencyKey: randomUUID(), pickupAt: "2026-12-20T10:00", returnAt: "2026-12-22T10:00" }, { now: NOW }),
      "UNAVAILABLE",
    );
    expect(await db().booking.count()).toBe(before);
  });

  it("Nova Poshta: a purchase alone is sent soon (arrives after transit), needs the TTN, completes on delivery", async () => {
    const { owner, costume, customer } = await setup();
    const res = await checkout(customer, { ...buy(costume.variant()), deliveryMethod: "NOVA_POSHTA", handoverAt: undefined, novaPoshta: np }, { now: NOW });
    const id = res.orders[0]!.bookingId;
    const b = await db().booking.findUniqueOrThrow({ where: { id }, include: { delivery: true } });
    expect(b).toMatchObject({ pickupAt: null, deliveryAmount: null });
    expect(b.startDate.toISOString().slice(0, 10)).toBe("2026-12-02"); // today + 1 transit day
    expect(b.delivery).toMatchObject({ recipientName: np.recipientName, city: "Київ", warehouse: "Відділення №1" });
    await transitionBooking(owner, { bookingId: id, to: "PREPARING" });
    await transitionBooking(owner, { bookingId: id, to: "READY_TO_SHIP" });
    await expectDomainError(transitionBooking(owner, { bookingId: id, to: "COMPLETED" }), "INVALID_TRANSITION"); // ship first
    await expectDomainError(transitionBooking(owner, { bookingId: id, to: "SHIPPED_TO_CUSTOMER" }), "WAYBILL_REQUIRED");
    await addWaybill(owner, { bookingId: id, direction: "OUTBOUND", number: "20450000000001" });
    await transitionBooking(owner, { bookingId: id, to: "SHIPPED_TO_CUSTOMER" });
    expect((await unitsOf(id))[0]!.unit.state).toBe("RESERVED"); // on the way, not rented
    await transitionBooking(owner, { bookingId: id, to: "COMPLETED" });
    expect((await unitsOf(id))[0]!.unit.state).toBe("SOLD");
    expect((await db().delivery.findUniqueOrThrow({ where: { bookingId: id } })).status).toBe("DELIVERED");
  });

  it("cancelling or an expired unpaid hold gives the unit back to rentals; overdue logic never touches purchases", async () => {
    const { owner, costume, customer } = await setup();
    const first = await checkout(customer, buy(costume.variant()), { now: NOW });
    await cancelBooking(customer, { bookingId: first.orders[0]!.bookingId, reason: "передумала" });
    const cancelled = await db().booking.findUniqueOrThrow({ where: { id: first.orders[0]!.bookingId } });
    expect(cancelled.status).toBe("CANCELLED");
    expect((await unitsOf(cancelled.id))[0]!.allocations.every((a) => !a.active)).toBe(true);
    expect(computeBalances(await db().ledgerEntry.findMany({ where: { bookingId: cancelled.id } })).charged).toBe(0);
    expect(await db().notification.count({ where: { bookingId: cancelled.id, templateKey: "admin.booking_cancelled" } })).toBe(1);
    await book(await makeCustomer(), pickupBooking(costume.variant())); // the unit is free for rentals again

    await configure(owner, { prepayment: { enabled: true, holdMinutes: 30 } });
    const costume2 = await makeCostume(owner, { units: 1 });
    await updateProduct(owner, { productId: costume2.product.id, patch: { salePrice: SALE_PRICE } });
    const held = await checkout(customer, buy(costume2.variant()), { now: NOW });
    expect(await expireUnpaidHolds({ now: hoursAfter(NOW, 1) })).toContain(held.orders[0]!.bookingId);
    expect(await checkPurchase({ items: [{ variantId: costume2.variant(), quantity: 1 }] }, { now: hoursAfter(NOW, 1) })).toMatchObject({ available: true });

    const third = await checkout(customer, buy(costume2.variant(), { handoverAt: "2026-12-06T10:00" }), { now: hoursAfter(NOW, 2) });
    expect(await markOverdueBookings({ now: hoursAfter(NOW, 24 * 400) })).not.toContain(third.orders[0]!.bookingId);
  });

  it("money: a payment, a card payment due, and the owner's price change; dates of a purchase cannot change", async () => {
    const { owner, costume, customer } = await setup();
    const id = (await checkout(customer, buy(costume.variant()), { now: NOW })).orders[0]!.bookingId;
    const balances = computeBalances(await db().ledgerEntry.findMany({ where: { bookingId: id } }));
    const booking = await db().booking.findUniqueOrThrow({ where: { id } });
    expect(cardPaymentDue(booking, balances)).toEqual({ purpose: "BALANCE", amount: SALE_PRICE });

    await expectDomainError(changeBookingPrices(owner, { bookingId: id, rentAmount: 1000, reason: "тест" }), "VALIDATION");
    const changed = await changeBookingPrices(owner, { bookingId: id, saleAmount: 250_000, reason: "знижка" });
    expect(changed).toMatchObject({ changed: true, saleAmount: 250_000, totalDue: 250_000 });
    expect((await unitsOf(id))[0]!.salePrice).toBe(250_000);
    expect(await db().booking.findUniqueOrThrow({ where: { id } })).toMatchObject({ saleAmount: 250_000, totalDue: 250_000 });

    await recordPayment(owner, { bookingId: id, amount: 250_000, method: "CASH", idempotencyKey: randomUUID() });
    const paid = await db().booking.findUniqueOrThrow({ where: { id } });
    expect(paid.paymentStatus).toBe("PAID");
    const after = computeBalances(await db().ledgerEntry.findMany({ where: { bookingId: id } }));
    expect(after).toMatchObject({ netPaid: 250_000, depositReceived: 0 });
    expect(cardPaymentDue(paid, after)).toBeNull();

    await expectDomainError(changeBookingDates(owner, { bookingId: id, pickupAt: "2026-12-07T10:00", returnAt: "2026-12-08T10:00" }), "INVALID_TRANSITION");
  });

  it("owner panel and admin bot show a purchase: hand-over, price, «Видано покупцю», no deposit", async () => {
    const { owner, costume, customer } = await setup();
    const id = (await checkout(customer, buy(costume.variant()), { now: NOW })).orders[0]!.bookingId;
    await transitionBooking(owner, { bookingId: id, to: "PREPARING" });
    await transitionBooking(owner, { bookingId: id, to: "READY_TO_SHIP" });
    const panel = await getPanelBooking(owner, id);
    // «Видано покупцю» goes through the hand-over check since D-092, not a plain button.
    expect(panel.actions.transitions).not.toContain("COMPLETED");
    expect(panel.actions.handover).toMatchObject({ kind: "HANDOVER", target: "COMPLETED" });
    expect(panel.reminders.active).toBe(false);
    const data = (await getAdminBooking(owner, id))!;
    const text = renderCard(data);
    expect(text).toContain("Купівля");
    expect(text).toContain("Отримання");
    expect(text).not.toContain("Завдаток");
    const buttons = JSON.stringify(cardButtons(data, owner));
    expect(buttons).not.toContain("Видано покупцю");
    expect(buttons).not.toContain("Завдаток отримано");
    expect(buttons).not.toContain("Змінити дати");
  });
});

describe("Mini App: «Купити» / «Забронювати» through the API (D-066)", () => {
  const TOKEN = "123456:TEST-token-sales";
  const saved = process.env.TELEGRAM_CLIENT_BOT_TOKEN;
  beforeAll(() => {
    process.env.TELEGRAM_CLIENT_BOT_TOKEN = TOKEN;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.TELEGRAM_CLIENT_BOT_TOKEN;
    else process.env.TELEGRAM_CLIENT_BOT_TOKEN = saved;
  });
  beforeEach(resetDb);

  const initData = (user: Record<string, unknown>) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user) });
    const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
    p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(TOKEN).digest()).update(dcs).digest("hex"));
    return p.toString();
  };
  const req = (path: string, body: unknown) =>
    new Request(`http://localhost${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { authorization: `tma ${initData({ id: 777000222, first_name: "Олена" })}`, "content-type": "application/json", "x-forwarded-for": randomUUID() },
    });

  it("purchase check, then checkout: purchase alone with a pickup time; the same submit twice orders once", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const costume = await makeCostume(owner, { units: 1 });
    await updateProduct(owner, { productId: costume.product.id, patch: { salePrice: SALE_PRICE } });

    const check = await purchaseRoute.POST(req("/api/storefront/purchase", { items: [{ variantId: costume.variant(), quantity: 1 }] }));
    expect(await check.json()).toMatchObject({ available: true, saleAmount: SALE_PRICE });

    const body = {
      idempotencyKey: randomUUID(), deliveryMethod: "PICKUP", handoverAt: "2027-02-01T10:00",
      rentalItems: [], purchaseItems: [{ variantId: costume.variant(), quantity: 1 }],
      contactName: "Олена Шевченко", contactFirstName: "Олена", contactLastName: "Шевченко", contactPhone: "0671234567",
    };
    const first = await checkoutRoute.POST(req("/api/me/checkout", body));
    expect(first.status).toBe(201);
    const created = (await first.json()) as { orders: Array<{ kind: string; number: string }> };
    expect(created.orders).toEqual([expect.objectContaining({ kind: "SALE" })]);
    const second = await checkoutRoute.POST(req("/api/me/checkout", body));
    expect(second.status).toBe(200);
    expect(await db().booking.count()).toBe(1);
    expect((await db().customer.findFirstOrThrow({ where: { telegramId: 777000222n } })).profileLastName).toBe("Шевченко");

    // Nothing in the cart → a validation error. (A purchase alone without a pickup time is fine since D-090.)
    expect((await checkoutRoute.POST(req("/api/me/checkout", { ...body, idempotencyKey: randomUUID(), purchaseItems: [] }))).status).toBe(400);
  });
});
