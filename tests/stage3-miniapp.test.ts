import { createHmac } from "node:crypto";
import { randomUUID } from "node:crypto";
import { sign as libSign, validate as libValidate } from "@telegram-apps/init-data-node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verifyInitData } from "@/server/auth/telegram-init-data";
import { isPickupSlot, pickupSlots } from "@/server/services/pickup-schedule";
import { settingsSchema } from "@/server/services/settings";
import { updatePickupDetails } from "@/server/services/delivery";
import { createCategory } from "@/server/services/catalog";
import * as meBookings from "@/app/api/me/bookings/route";
import * as meRoute from "@/app/api/me/route";
import * as meBooking from "@/app/api/me/bookings/[id]/route";
import * as meCancel from "@/app/api/me/bookings/[id]/cancel/route";
import * as products from "@/app/api/storefront/products/route";
import * as product from "@/app/api/storefront/products/[slug]/route";
import * as availability from "@/app/api/storefront/availability/route";
import * as calendar from "@/app/api/storefront/calendar/route";
import * as publicSettings from "@/app/api/storefront/settings/route";
import * as slots from "@/app/api/storefront/pickup-slots/route";
import { configure, db, makeCostume, makeOwner, resetDb } from "./helpers";

const TOKEN = "123456:TEST-token-for-unit-tests";
const now = () => new Date();

/** Independent signer (plain node:crypto) — not the production code under test. */
function signInitData(user: Record<string, unknown>, opts: { token?: string; authDate?: Date; extra?: Record<string, string> } = {}) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor((opts.authDate ?? now()).getTime() / 1000)),
    query_id: "AAH-test",
    user: JSON.stringify(user),
    ...opts.extra,
  });
  const dcs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = createHmac("sha256", "WebAppData").update(opts.token ?? TOKEN).digest();
  params.set("hash", createHmac("sha256", secret).update(dcs).digest("hex"));
  return params.toString();
}

const USER = { id: 777000111, first_name: "Олена", last_name: "Тест", language_code: "uk" };

describe("Telegram initData verification (SPEC §23 #22)", () => {
  it("accepts valid data and returns the user", () => {
    const res = verifyInitData(signInitData(USER), TOKEN);
    expect(res.user.id).toBe(USER.id);
    expect(res.user.first_name).toBe("Олена");
  });
  it("agrees with @telegram-apps/init-data-node in both directions (incl. the `signature` field)", () => {
    const ours = signInitData(USER, { extra: { signature: "c2lnbmF0dXJl" } });
    expect(() => libValidate(ours, TOKEN)).not.toThrow();
    const theirs = libSign({ user: USER as never, query_id: "AAH-lib" } as never, TOKEN, now());
    expect(verifyInitData(theirs, TOKEN).user.id).toBe(USER.id);
  });
  it("rejects tampering, a wrong bot token, expired and future data, missing hash", () => {
    const valid = signInitData(USER);
    const tampered = valid.replace(encodeURIComponent('"id":777000111'), encodeURIComponent('"id":1'));
    expect(tampered).not.toBe(valid);
    expect(() => verifyInitData(tampered, TOKEN)).toThrow(/Invalid Telegram session/);
    expect(() => verifyInitData(valid, "999:other-bot")).toThrow();
    const old = signInitData(USER, { authDate: new Date(Date.now() - 25 * 3600_000) });
    expect(() => verifyInitData(old, TOKEN)).toThrow();
    const future = signInitData(USER, { authDate: new Date(Date.now() + 3600_000) });
    expect(() => verifyInitData(future, TOKEN)).toThrow();
    expect(() => verifyInitData("auth_date=1&user=%7B%7D", TOKEN)).toThrow();
  });
});

describe("pickup schedule (D-038)", () => {
  const pickup = settingsSchema.parse({
    pickup: { enabled: true, address: "x", weekdays: [1, 2, 3, 4, 5, 6], openTime: "10:00", closeTime: "19:00", slotMinutes: 60 },
  }).pickup;
  it("Mon–Sat slots from the schedule, none on Sunday", () => {
    const monday = pickupSlots(pickup, "2026-12-07", new Date("2026-12-01T00:00:00Z"));
    expect(monday[0]).toBe("10:00");
    expect(monday.at(-1)).toBe("18:00");
    expect(monday).toHaveLength(9);
    expect(pickupSlots(pickup, "2026-12-13", new Date("2026-12-01T00:00:00Z"))).toEqual([]);
  });
  it("drops past slots of today and validates exact slot starts", () => {
    const todaySlots = pickupSlots(pickup, "2026-12-07", new Date("2026-12-07T12:30:00Z")); // 14:30 Kyiv
    expect(todaySlots[0]).toBe("15:00");
    expect(isPickupSlot(pickup, new Date("2026-12-07T10:00:00Z"))).toBe(true); // 12:00 Kyiv
    expect(isPickupSlot(pickup, new Date("2026-12-07T10:30:00Z"))).toBe(false);
    expect(isPickupSlot(pickup, new Date("2026-12-07T17:00:00Z"))).toBe(false); // 19:00 = closing
    expect(isPickupSlot(pickup, new Date("2026-12-13T10:00:00Z"))).toBe(false); // Sunday
  });
});

describe("Mini App API (stage 3)", () => {
  const savedToken = process.env.TELEGRAM_CLIENT_BOT_TOKEN;
  beforeAll(() => {
    process.env.TELEGRAM_CLIENT_BOT_TOKEN = TOKEN;
  });
  afterAll(() => {
    process.env.TELEGRAM_CLIENT_BOT_TOKEN = savedToken;
  });
  beforeEach(resetDb);

  const req = (path: string, init: RequestInit & { user?: Record<string, unknown> | null; ip?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.user !== null) headers.set("authorization", `tma ${signInitData(init.user ?? USER)}`);
    headers.set("x-forwarded-for", init.ip ?? randomUUID());
    if (init.body) headers.set("content-type", "application/json");
    return new Request(`http://localhost${path}`, { ...init, headers });
  };
  const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });

  /** A future Monday/Tuesday in Kyiv with schedule-aligned times. */
  const PICKUP = { pickupAt: "2027-02-01T10:00", returnAt: "2027-02-03T10:00" };

  async function setup() {
    const owner = await makeOwner();
    await configure(owner, {
      pickup: { enabled: true, address: "Адреса 1", weekdays: [1, 2, 3, 4, 5, 6], openTime: "10:00", closeTime: "19:00", slotMinutes: 60 },
    });
    const costume = await makeCostume(owner, { units: 1 });
    return { owner, costume };
  }

  it("checkout is the only place contacts are asked: name, surname, phone, optional news consent (D-058)", async () => {
    const { costume } = await setup();
    const base = { deliveryMethod: "PICKUP", items: [{ variantId: costume.variant(), quantity: 1 }], contactPhone: "0671234567" };
    const post = (extra: Record<string, unknown>) =>
      meBookings.POST(req("/api/me/bookings", { method: "POST", body: JSON.stringify({ ...base, idempotencyKey: randomUUID(), ...extra }) }));
    const contacts = { contactName: "Олена Шевченко", contactFirstName: "Олена", contactLastName: "Шевченко" };

    expect((await post({ ...PICKUP, ...contacts, marketingConsent: false })).status).toBe(201);
    let c = await db().customer.findUniqueOrThrow({ where: { telegramId: BigInt(USER.id) } });
    expect(c).toMatchObject({ profileFirstName: "Олена", profileLastName: "Шевченко", phone: "+380671234567", marketingConsent: false });
    expect(c.profileCompletedAt).not.toBeNull();

    expect((await post({ pickupAt: "2027-02-08T10:00", returnAt: "2027-02-10T10:00", ...contacts, marketingConsent: true })).status).toBe(201);
    c = await db().customer.findUniqueOrThrow({ where: { id: c.id } });
    expect(c.marketingConsent).toBe(true);
    expect((await db().auditLog.findFirstOrThrow({ where: { entityId: c.id, action: "customer.marketing_consent" } })).data).toEqual({ via: "checkout" });
    const me = await (await meRoute.GET(req("/api/me"))).json();
    expect(me.customer).toMatchObject({ firstName: "Олена", lastName: "Шевченко", phone: "+380671234567", marketingConsent: true });

    // An unticked box on the next order never unsubscribes; invalid names do not break the booking.
    expect((await post({ pickupAt: "2027-02-15T10:00", returnAt: "2027-02-17T10:00", contactName: "Олена Ш", contactFirstName: "http://x", contactLastName: "1", marketingConsent: false })).status).toBe(201);
    c = await db().customer.findUniqueOrThrow({ where: { id: c.id } });
    expect(c).toMatchObject({ marketingConsent: true, profileFirstName: "Олена", profileLastName: "Шевченко" });
  });

  it("booking needs a verified Telegram session; identity never comes from the body", async () => {
    const { costume } = await setup();
    const body = { idempotencyKey: randomUUID(), deliveryMethod: "PICKUP", ...PICKUP, items: [{ variantId: costume.variant(), quantity: 1 }], contactName: "Олена", contactPhone: "0671234567" };
    const anon = await meBookings.POST(req("/api/me/bookings", { method: "POST", body: JSON.stringify(body), user: null }));
    expect(anon.status).toBe(401);
    const forged = await meBookings.POST(new Request("http://localhost/api/me/bookings", {
      method: "POST", body: JSON.stringify(body), headers: { authorization: `tma ${signInitData(USER, { token: "1:wrong" })}`, "content-type": "application/json" },
    }));
    expect(forged.status).toBe(401);
    const other = await db().customer.create({ data: { telegramId: 5n } });
    const res = await meBookings.POST(req("/api/me/bookings", { method: "POST", body: JSON.stringify({ ...body, customerId: other.id }) }));
    expect(res.status).toBe(201);
    const { bookingId, number } = (await res.json()) as { bookingId: string; number: string };
    expect(number).toMatch(/^R-\d{4}-\d{6}$/);
    const booking = await db().booking.findUniqueOrThrow({ where: { id: bookingId }, include: { customer: true } });
    expect(booking.customer.telegramId).toBe(BigInt(USER.id)); // not `other`
    expect(booking.source).toBe("MINI_APP");
    expect(booking.customer.phone).toBe("+380671234567");
    const again = await meBookings.POST(req("/api/me/bookings", { method: "POST", body: JSON.stringify(body) }));
    expect(again.status).toBe(200); // idempotent replay
  });

  it("customers must use pickup slots from the schedule", async () => {
    const { costume } = await setup();
    const base = { deliveryMethod: "PICKUP", items: [{ variantId: costume.variant(), quantity: 1 }], contactName: "Олена", contactPhone: "0671234567" };
    for (const times of [{ pickupAt: "2027-02-01T10:30", returnAt: "2027-02-03T10:00" }, { pickupAt: "2027-01-31T10:00", returnAt: "2027-02-03T10:00" }]) {
      const res = await meBookings.POST(req("/api/me/bookings", { method: "POST", body: JSON.stringify({ ...base, ...times, idempotencyKey: randomUUID() }) }));
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("PICKUP_SLOT_INVALID");
    }
  });

  it("my bookings: list, own card only, cancel", async () => {
    const { costume } = await setup();
    const body = { idempotencyKey: randomUUID(), deliveryMethod: "PICKUP", ...PICKUP, items: [{ variantId: costume.variant(), quantity: 1 }], contactName: "Олена", contactPhone: "0671234567" };
    const created = (await (await meBookings.POST(req("/api/me/bookings", { method: "POST", body: JSON.stringify(body) }))).json()) as { bookingId: string };
    const list = (await (await meBookings.GET(req("/api/me/bookings"))).json()) as { bookings: Array<{ id: string; startDate: string }> };
    expect(list.bookings.map((b) => b.id)).toEqual([created.bookingId]);
    expect(list.bookings[0]!.startDate).toBe("2027-02-01");
    const stranger = { id: 42, first_name: "Чужий" };
    expect((await meBooking.GET(req(`/api/me/bookings/${created.bookingId}`, { user: stranger }), ctx({ id: created.bookingId }))).status).toBe(404);
    const card = (await (await meBooking.GET(req(`/api/me/bookings/${created.bookingId}`), ctx({ id: created.bookingId }))).json()) as {
      booking: { canCancel: boolean; delivery: { pickupAddress: string }; notifications: unknown[] };
    };
    expect(card.booking.canCancel).toBe(true);
    expect(card.booking.delivery.pickupAddress).toBe("Адреса 1");
    expect(card.booking.notifications).toHaveLength(1);
    const cancelled = await meCancel.POST(req(`/api/me/bookings/${created.bookingId}/cancel`, { method: "POST", body: JSON.stringify({ reason: "plans changed" }) }), ctx({ id: created.bookingId }));
    expect(cancelled.status).toBe(200);
    expect((await db().booking.findUniqueOrThrow({ where: { id: created.bookingId } })).status).toBe("CANCELLED");
  });

  it("storefront: only published costumes, search, product card, settings and slots", async () => {
    const { owner, costume } = await setup();
    const hidden = await makeCostume(owner);
    await db().product.update({ where: { id: hidden.product.id }, data: { status: "DRAFT" } });
    const list = (await (await products.GET(new Request("http://localhost/api/storefront/products"))).json()) as { products: Array<{ id: string; priceFrom: number }> };
    expect(list.products.map((p) => p.id)).toEqual([costume.product.id]);
    expect(list.products[0]!.priceFrom).toBe(80_000);
    const found = (await (await products.GET(new Request(`http://localhost/api/storefront/products?q=${encodeURIComponent("костюм")}`))).json()) as { products: unknown[] };
    expect(found.products).toHaveLength(1);
    const none = (await (await products.GET(new Request("http://localhost/api/storefront/products?q=zzz"))).json()) as { products: unknown[] };
    expect(none.products).toHaveLength(0);
    const card = await product.GET(new Request("http://localhost"), ctx({ slug: costume.product.slug }));
    expect(card.status).toBe(200);
    const draft = await product.GET(new Request("http://localhost"), ctx({ slug: hidden.product.slug }));
    expect(draft.status).toBe(404);
    const s = (await (await publicSettings.GET(new Request("http://localhost/api/storefront/settings"))).json()) as { settings: { pickup: { available: boolean }; texts: Record<string, string | null> } };
    expect(s.settings.pickup.available).toBe(true);
    expect(s.settings.texts["terms.rental"]).toBeNull(); // not written by the owner yet → shown honestly
    const sl = (await (await slots.GET(new Request("http://localhost/api/storefront/pickup-slots?date=2027-02-01"))).json()) as { slots: string[] };
    expect(sl.slots[0]).toBe("10:00");
  });

  it("availability: estimate, busy days in the calendar, similar costumes as alternatives", async () => {
    const { owner } = await setup();
    const cat = await createCategory(owner, { slug: "heroes", name: { uk: "Герої" }, isPublished: true });
    const a = await makeCostume(owner);
    const b = await makeCostume(owner);
    await db().product.updateMany({ where: { id: { in: [a.product.id, b.product.id] } }, data: { categoryId: cat!.id } });
    const book = { idempotencyKey: randomUUID(), deliveryMethod: "PICKUP", ...PICKUP, items: [{ variantId: a.variant(), quantity: 1 }], contactName: "Олена", contactPhone: "0671234567" };
    expect((await meBookings.POST(req("/api/me/bookings", { method: "POST", body: JSON.stringify(book) }))).status).toBe(201);
    const res = await availability.POST(req("/api/storefront/availability", {
      method: "POST", user: null, body: JSON.stringify({ items: [{ variantId: a.variant(), quantity: 1 }], deliveryMethod: "PICKUP", ...PICKUP }),
    }));
    const data = (await res.json()) as { available: boolean; estimate: { rentAmount: number; depositAmount: number; totalDue: number }; alternatives: { otherProducts: Array<{ productId: string }> } };
    expect(data.available).toBe(false);
    expect(data.estimate).toMatchObject({ rentAmount: 160_000, depositAmount: 200_000, totalDue: 360_000 });
    expect(data.alternatives.otherProducts.map((p) => p.productId)).toEqual([b.product.id]);
    const cal = (await (await calendar.GET(new Request(`http://localhost/api/storefront/calendar?variants=${a.variant()}&from=2027-01-30&to=2027-02-05`))).json()) as { days: Array<{ date: string; free: boolean }> };
    const byDate = Object.fromEntries(cal.days.map((d) => [d.date, d.free]));
    expect(byDate["2027-01-30"]).toBe(true);
    expect(byDate["2027-02-02"]).toBe(false);
    expect(byDate["2027-02-05"]).toBe(true);
  });

  it("rate limits availability checks per client", async () => {
    await setup();
    const ip = "203.0.113.7";
    let last = 0;
    for (let i = 0; i < 61; i++) {
      last = (await availability.POST(req("/api/storefront/availability", { method: "POST", user: null, ip, body: JSON.stringify({ items: [], deliveryMethod: "PICKUP" }) }))).status;
    }
    expect(last).toBe(429);
  });

  it("staff can change the pickup address of a booking; the customer is notified", async () => {
    const { owner, costume } = await setup();
    const body = { idempotencyKey: randomUUID(), deliveryMethod: "PICKUP", ...PICKUP, items: [{ variantId: costume.variant(), quantity: 1 }], contactName: "Олена", contactPhone: "0671234567" };
    const { bookingId } = (await (await meBookings.POST(req("/api/me/bookings", { method: "POST", body: JSON.stringify(body) }))).json()) as { bookingId: string };
    await updatePickupDetails(owner, { bookingId, address: "Нова адреса 5" });
    expect((await db().delivery.findUniqueOrThrow({ where: { bookingId } })).pickupAddress).toBe("Нова адреса 5");
    expect(await db().notification.count({ where: { templateKey: "pickup.details_changed" } })).toBe(1);
  });
});
