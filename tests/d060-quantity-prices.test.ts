import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as categoriesRoute from "@/app/api/admin/categories/route";
import * as productRoute from "@/app/api/admin/products/[id]/route";
import { renderCard } from "@/bots/admin/card";
import { slugify } from "@/lib/translit";
import { changeBookingDates, changeBookingItems, checkAvailability } from "@/server/services/booking";
import { createCategory, updateCategory, updateProduct } from "@/server/services/catalog";
import { getProductForAdmin, listCategoriesForAdmin } from "@/server/services/catalog-admin";
import {
  buildQuote, parseQuantityTiers, quantityDayPrice, snapshotQuantityGroups, type QuantityTier, type UnitPrice,
} from "@/server/services/pricing";
import { settingsSchema } from "@/server/services/settings";
import { getAdminBooking } from "@/server/services/admin-queries";
import { createStaffAccount, loginStaff } from "@/server/services/staff";
import { getProductBySlug } from "@/server/services/storefront";
import {
  NOW, book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, makeStaff, pickupBooking, resetDb,
} from "./helpers";

/**
 * The owner's poster «1 — 500, 2 — 900, 3 — 1200, 4 — 1400 грн/доба» (here only as test values):
 * 500 is the costume's day price (1 piece), the table holds the rows from 2 pieces. Owner's correction
 * of 30.11: the table counts identical costumes only — different costumes are not summed (D-060).
 */
const TABLE: QuantityTier[] = [
  { quantity: 2, dayPrice: 90_000 }, { quantity: 3, dayPrice: 120_000 }, { quantity: 4, dayPrice: 140_000 },
];
const rental = settingsSchema.parse({}).rental;
const unit = (dayPrice: number, group: string | null = "dino", tiers = TABLE, extraDayPrice: number | null = null): UnitPrice => ({
  dayPrice, extraDayPrice, deposit: 100_000, quantityGroup: group ? { key: group, tiers } : null,
});
const quote = (days: number, units: UnitPrice[], durationDiscounts = rental.durationDiscounts) =>
  buildQuote({ days, units, rental: { ...rental, durationDiscounts }, deliveryAmount: 0 });

describe("quantity prices «Чим більше — тим вигідніше» (D-060)", () => {
  it("exact rows of the costume's table; one costume costs its day price", () => {
    expect([1, 2, 3, 4].map((q) => quantityDayPrice(TABLE, q, q * 50_000))).toEqual([50_000, 90_000, 120_000, 140_000]);
    expect(quantityDayPrice(TABLE, 1, 70_000)).toBe(70_000);
  });

  it("beyond the table: the last row + each further costume at its regular price", () => {
    expect(quantityDayPrice(TABLE, 5, 250_000)).toBe(190_000); // 1400 + 500
    expect(quantityDayPrice(TABLE, 6, 300_000)).toBe(240_000); // 1400 + 2 × 500
  });

  it("gaps, below the first row, a row above the regular price, an empty table, odd amounts", () => {
    const gaps = [{ quantity: 3, dayPrice: 120_000 }, { quantity: 5, dayPrice: 180_000 }];
    expect(quantityDayPrice(gaps, 2, 100_000)).toBe(100_000); // below the first row → regular
    expect(quantityDayPrice(gaps, 4, 200_000)).toBe(170_000); // row «3» + one more at 500
    expect(quantityDayPrice(gaps, 5, 250_000)).toBe(180_000);
    expect(quantityDayPrice([{ quantity: 2, dayPrice: 120_000 }], 2, 100_000)).toBe(100_000); // never above regular
    expect(quantityDayPrice([], 4, 200_000)).toBe(200_000);
    // Any amount to the kopeck: 438 ₴ per piece, 4 pieces for 1 436,50 ₴.
    expect(quantityDayPrice([{ quantity: 4, dayPrice: 143_650 }], 4, 4 * 43_800)).toBe(143_650);
  });

  it("quote: 4 identical costumes → the row «4», the discount is shown separately, deposits are not touched", () => {
    const q = quote(1, [unit(50_000), unit(50_000), unit(50_000), unit(50_000)]);
    expect(q).toMatchObject({ rentSubtotal: 200_000, quantityDiscountAmount: 60_000, discountAmount: 60_000, rentAmount: 140_000 });
    expect(q.quantityDiscounts).toEqual([
      { key: "dino", quantity: 4, regularDayPrice: 200_000, dayPrice: 140_000, amount: 60_000, tiers: TABLE },
    ]);
    expect(q.depositAmount).toBe(4 * 100_000);
    expect(q.totalDue).toBe(140_000 + 4 * 100_000);
  });

  it("different costumes are not summed: each counts its own pieces", () => {
    // 2 dinos → 900 (−100); 1 mouse with its own table → 1 piece, its price; a costume without a table → its price.
    const q = quote(1, [unit(50_000), unit(50_000), unit(70_000, "mouse"), unit(80_000, null)]);
    expect(q.quantityDiscountAmount).toBe(10_000);
    expect(q.rentAmount).toBe(90_000 + 70_000 + 80_000);
    // Mouse + cat + 2 dinos is not «4 pieces»: only the two dinos get the row «2».
    const mixed = quote(1, [unit(50_000, "mouse"), unit(50_000, "cat"), unit(50_000), unit(50_000)]);
    expect(mixed.rentAmount).toBe(50_000 + 50_000 + 90_000);
  });

  it("multi-day rent with an extra-day price", () => {
    // 3 days: each 500 + 2 × 300 = 1100; 2 pieces 2200 × (900 / 1000) = 1980.
    const q = quote(3, [unit(50_000, "dino", TABLE, 30_000), unit(50_000, "dino", TABLE, 30_000)]);
    expect(q).toMatchObject({ rentSubtotal: 220_000, quantityDiscountAmount: 22_000, rentAmount: 198_000 });
  });

  it("the duration discount applies after the quantity discount", () => {
    const q = quote(3, [unit(50_000), unit(50_000), unit(50_000), unit(50_000)], [{ minDays: 3, percent: 10 }]);
    // 4 × 500 × 3 = 6000 → 1400 × 3 = 4200 → −10% = 3780.
    expect(q).toMatchObject({ rentSubtotal: 600_000, quantityDiscountAmount: 180_000, discountPercent: 10, discountAmount: 222_000, rentAmount: 378_000 });
  });

  it("tables from the database and from the price snapshot are sanitised", () => {
    expect(parseQuantityTiers([
      { quantity: 3, dayPrice: 120_000 }, { quantity: 2, dayPrice: 90_000 }, { quantity: "4", dayPrice: 1 },
      { quantity: 1, dayPrice: 50_000 }, { quantity: 5, dayPrice: 0 }, null, { quantity: 3, dayPrice: 110_000 },
    ])).toEqual([{ quantity: 2, dayPrice: 90_000 }, { quantity: 3, dayPrice: 110_000 }]);
    expect(parseQuantityTiers({ quantity: 1 })).toEqual([]);
    const q = quote(1, [unit(50_000), unit(50_000)]);
    expect(snapshotQuantityGroups(JSON.parse(JSON.stringify(q))).get("dino")).toEqual(TABLE);
    expect(snapshotQuantityGroups(null).size).toBe(0);
    expect(snapshotQuantityGroups({ quantityDiscounts: [{ key: 1, tiers: TABLE }] }).size).toBe(0);
  });

  it("slugs from Ukrainian names", () => {
    expect(slugify("Надувні костюми")).toBe("naduvni-kostiumy");
    expect(slugify("Дід Мороз і Снігурочка")).toBe("did-moroz-i-snihurochka");
    expect(slugify("!!!", "category")).toBe("category");
    expect(slugify("а".repeat(59) + " б")).not.toMatch(/-$/);
  });
});

describe("quantity prices in the catalog and bookings (D-060)", () => {
  beforeEach(resetDb);

  async function setup() {
    const owner = await makeOwner();
    await configure(owner);
    const mouse = await makeCostume(owner, { units: 2, inflatable: true, dayPrice: 50_000 });
    const dino = await makeCostume(owner, { units: 4, inflatable: true, dayPrice: 50_000 });
    for (const c of [mouse, dino]) {
      await updateProduct(owner, { productId: c.product.id, patch: { quantityPrices: [...TABLE].reverse() } });
    }
    return { owner, mouse, dino };
  }

  it("the costume's table: saved sorted, checked, owner only; prices and deposit to the kopeck", async () => {
    const { owner, dino } = await setup();
    const id = dino.product.id;
    expect((await db().product.findUniqueOrThrow({ where: { id } })).quantityPrices).toEqual(TABLE);
    expect((await getProductForAdmin(owner, id)).quantityPrices).toEqual(TABLE);
    const patch = (quantityPrices: Array<{ quantity: number; dayPrice: number }>) => updateProduct(owner, { productId: id, patch: { quantityPrices } });
    await expectDomainError(patch([{ quantity: 2, dayPrice: 90_000 }, { quantity: 2, dayPrice: 80_000 }]), "VALIDATION");
    await expectDomainError(patch([{ quantity: 1, dayPrice: 50_000 }]), "VALIDATION"); // 1 piece = the day price
    await expectDomainError(patch([{ quantity: 2, dayPrice: 0 }]), "VALIDATION");
    await expectDomainError(patch(Array.from({ length: 31 }, (_, i) => ({ quantity: i + 2, dayPrice: 1 }))), "VALIDATION");
    await expectDomainError(updateProduct(await makeStaff(), { productId: id, patch: { quantityPrices: [] } }), "FORBIDDEN");
    // Odd amounts to the kopeck: price 438 ₴, deposit 1 436,50 ₴, 4 pieces 1 436,50 ₴.
    await updateProduct(owner, { productId: id, patch: { dayPrice: 43_800, deposit: 143_650, quantityPrices: [{ quantity: 4, dayPrice: 143_650 }] } });
    expect(await db().product.findUniqueOrThrow({ where: { id } })).toMatchObject({
      dayPrice: 43_800, deposit: 143_650, quantityPrices: [{ quantity: 4, dayPrice: 143_650 }],
    });
  });

  it("categories: auto slug, rename, owner only", async () => {
    const owner = await makeOwner();
    const cat = (await createCategory(owner, { name: { uk: "Надувні костюми" }, isPublished: true }))!;
    expect(cat.slug).toBe("naduvni-kostiumy");
    expect((await createCategory(owner, { name: { uk: "Надувні костюми" } }))!.slug).toBe("naduvni-kostiumy-2");
    await expectDomainError(createCategory(owner, { slug: "naduvni-kostiumy", name: { uk: "Інші" } }), "CONFLICT");
    await expectDomainError(updateCategory(owner, { categoryId: "00000000-0000-4000-8000-000000000000", isPublished: false }), "NOT_FOUND");
    const staff = await makeStaff();
    await expectDomainError(createCategory(staff, { name: { uk: "Чужа" } }), "FORBIDDEN");
    await expectDomainError(updateCategory(staff, { categoryId: cat.id, isPublished: false }), "FORBIDDEN");
    await expectDomainError(listCategoriesForAdmin(staff), "FORBIDDEN");
    expect(await db().auditLog.count({ where: { action: "category.update", success: false } })).toBe(1);

    await updateCategory(owner, { categoryId: cat.id, name: { uk: "Надувні" }, isPublished: false });
    const costume = await makeCostume(owner);
    await db().product.update({ where: { id: costume.product.id }, data: { categoryId: cat.id } });
    const list = await listCategoriesForAdmin(owner);
    expect(list.find((c) => c.id === cat.id)).toEqual(expect.objectContaining({ name: { uk: "Надувні" }, isPublished: false, products: 1 }));
    expect(list[0]).not.toHaveProperty("quantityPrices");
  });

  it("the costume card shows its own table; a costume without one shows none", async () => {
    const { owner, mouse } = await setup();
    expect((await getProductBySlug(mouse.product.slug))?.quantityPrices).toEqual(TABLE);
    const plain = await makeCostume(owner);
    expect((await getProductBySlug(plain.product.slug))?.quantityPrices).toEqual([]);
  });

  it("mouse ×2 + dino ×2 are not summed: 900 + 900 per day; mouse + dino = 500 + 500", async () => {
    const { mouse, dino } = await setup();
    const period = { deliveryMethod: "PICKUP" as const, pickupAt: "2026-12-10T10:00", returnAt: "2026-12-12T10:00" };
    const pairs = await checkAvailability({ ...period, items: [{ variantId: mouse.variant(), quantity: 2 }, { variantId: dino.variant(), quantity: 2 }] }, { now: NOW });
    expect(pairs.estimate).toMatchObject({ billableDays: 2, rentSubtotal: 400_000, quantityDiscountAmount: 40_000, rentAmount: 360_000 });
    const singles = await checkAvailability({ ...period, items: [{ variantId: mouse.variant(), quantity: 1 }, { variantId: dino.variant(), quantity: 1 }] }, { now: NOW });
    expect(singles.estimate).toMatchObject({ quantityDiscountAmount: 0, rentAmount: 200_000 });
  });

  it("4 dinos → 1400 per day: booking, ledger, snapshot; deposits per piece", async () => {
    const { dino } = await setup();
    const { bookingId } = await book(await makeCustomer(), pickupBooking(dino.variant(), { items: [{ variantId: dino.variant(), quantity: 4 }] }));
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ billableDays: 2, rentAmount: 280_000, discountAmount: 120_000, depositAmount: 4 * 200_000 });
    const charge = await db().ledgerEntry.findFirstOrThrow({ where: { bookingId, type: "RENT_CHARGE" } });
    expect(charge.amount).toBe(280_000);
    const snap = b.pricingSnapshot as { quantityDiscounts: unknown[] };
    expect(snap.quantityDiscounts).toEqual([expect.objectContaining({ key: dino.product.id, quantity: 4, dayPrice: 140_000, tiers: TABLE })]);
  });

  it("deposits differ per costume, to the kopeck, and add up per piece; the owner sees each costume's deposit", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const mouse = await makeCostume(owner, { units: 1, deposit: 100_000 });
    const dino = await makeCostume(owner, { units: 2, deposit: 143_605 });
    const items = [{ variantId: mouse.variant(), quantity: 1 }, { variantId: dino.variant(), quantity: 2 }];
    const { bookingId } = await book(await makeCustomer(), pickupBooking(mouse.variant(), { items }));
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId }, include: { items: true } });
    expect(b.depositAmount).toBe(100_000 + 2 * 143_605);
    const byProduct = Object.fromEntries(b.items.map((i) => [i.productId, i.depositAmount]));
    expect(byProduct).toEqual({ [mouse.product.id]: 100_000, [dino.product.id]: 287_210 });
    const card = renderCard((await getAdminBooking(owner, bookingId))!).replace(/\s/g, " ");
    expect(card).toContain("завдаток 1 000 ₴");
    expect(card).toContain("завдаток 2 872,10 ₴");
    expect(card).toContain(`Завдаток ${"3 872,10 ₴"}`);
  });

  it("composition change re-prices with the current table; a date change keeps the booking-time table", async () => {
    const { owner, dino } = await setup();
    const { bookingId } = await book(await makeCustomer(), pickupBooking(dino.variant(), { items: [{ variantId: dino.variant(), quantity: 4 }] }));

    // 3 dinos instead of 4 → 1200 per day × 2 days.
    const changed = await changeBookingItems(owner, { bookingId, items: [{ variantId: dino.variant(), quantity: 3 }] }, { now: NOW });
    expect(changed).toMatchObject({ rentAmount: 240_000, rentDiff: -40_000 });

    // The owner changes the table later: the existing booking keeps its prices when the dates move.
    await updateProduct(owner, { productId: dino.product.id, patch: { quantityPrices: [] } });
    const moved = await changeBookingDates(owner, { bookingId, pickupAt: "2026-12-14T10:00", returnAt: "2026-12-17T10:00" }, { now: NOW });
    expect(moved).toMatchObject({ billableDays: 3, rentAmount: 360_000, rentDiff: 120_000 });
    expect(await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).toMatchObject({ rentAmount: 360_000, discountAmount: 90_000 });
  });
});

describe("panel API: costume table and categories (D-060)", () => {
  const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
  const OWNER_ID = 820000001;
  const STAFF_ID = 820000002;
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

  it("the panel saves a costume without a category: price and deposit change like any field", async () => {
    const owner = await makeOwner();
    const { product } = await makeCostume(owner, { dayPrice: 50_000, deposit: 143_650 });
    const path = `/api/admin/products/${product.id}`;
    // Exactly what the costume form sends: «— без категорії —» = null.
    const res = await productRoute.PATCH(req(path, OWNER_ID, "PATCH", { categoryId: null, dayPrice: 43_800, deposit: 150_025, quantityPrices: [] }), ctx(product.id));
    expect(res.status).toBe(200);
    expect(await db().product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ categoryId: null, dayPrice: 43_800, deposit: 150_025 });
    // And a costume can be taken out of its category.
    const cat = (await createCategory(owner, { name: { uk: "Надувні" } }))!;
    await db().product.update({ where: { id: product.id }, data: { categoryId: cat.id } });
    expect((await productRoute.PATCH(req(path, OWNER_ID, "PATCH", { categoryId: null }), ctx(product.id))).status).toBe(200);
    expect((await db().product.findUniqueOrThrow({ where: { id: product.id } })).categoryId).toBeNull();
  });

  it("owner edits a costume's table and creates categories; staff cannot", async () => {
    const owner = await makeOwner();
    const acc = await createStaffAccount(owner, { name: "Ірина", role: "STAFF" });
    await loginStaff(BigInt(STAFF_ID), acc.login, acc.password!);
    const { product } = await makeCostume(owner, { dayPrice: 50_000 });
    const path = `/api/admin/products/${product.id}`;

    const patched = await productRoute.PATCH(req(path, OWNER_ID, "PATCH", { quantityPrices: TABLE }), ctx(product.id));
    expect(patched.status).toBe(200);
    const card = await (await productRoute.GET(req(path, OWNER_ID), ctx(product.id))).json();
    expect(card.product.quantityPrices).toEqual(TABLE);
    const bad = await productRoute.PATCH(req(path, OWNER_ID, "PATCH", { quantityPrices: [{ quantity: 2, dayPrice: 1 }, { quantity: 2, dayPrice: 2 }] }), ctx(product.id));
    expect(bad.status).toBe(400);
    expect((await productRoute.PATCH(req(path, STAFF_ID, "PATCH", { quantityPrices: [] }), ctx(product.id))).status).toBe(403);
    expect((await db().product.findUniqueOrThrow({ where: { id: product.id } })).quantityPrices).toEqual(TABLE);

    const created = await categoriesRoute.POST(req("/api/admin/categories", OWNER_ID, "POST", { name: { uk: "Надувні" }, isPublished: true }));
    expect(created.status).toBe(201);
    expect((await created.json()).category).toMatchObject({ slug: "naduvni", isPublished: true });
    expect((await categoriesRoute.GET(req("/api/admin/categories", STAFF_ID))).status).toBe(403);
  });
});
