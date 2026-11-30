import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as categoriesRoute from "@/app/api/admin/categories/route";
import * as categoryRoute from "@/app/api/admin/categories/[id]/route";
import { slugify } from "@/lib/translit";
import { changeBookingDates, changeBookingItems, checkAvailability } from "@/server/services/booking";
import { createCategory, updateCategory } from "@/server/services/catalog";
import { listCategoriesForAdmin } from "@/server/services/catalog-admin";
import {
  buildQuote, parseQuantityTiers, quantityDayPrice, snapshotQuantityGroups, type QuantityTier, type UnitPrice,
} from "@/server/services/pricing";
import { settingsSchema } from "@/server/services/settings";
import { createStaffAccount, loginStaff } from "@/server/services/staff";
import { getProductBySlug } from "@/server/services/storefront";
import {
  NOW, book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, makeStaff, pickupBooking, resetDb,
} from "./helpers";

/**
 * The owner's poster «1 — 500, 2 — 900, 3 — 1200, 4 — 1400 грн/доба» (here only as test values):
 * 500 is the card price of one costume, the table holds the rows from 2 costumes.
 */
const TABLE: QuantityTier[] = [
  { quantity: 2, dayPrice: 90_000 }, { quantity: 3, dayPrice: 120_000 }, { quantity: 4, dayPrice: 140_000 },
];
const rental = settingsSchema.parse({}).rental;
const unit = (dayPrice: number, group: string | null = "inflatable", tiers = TABLE, extraDayPrice: number | null = null): UnitPrice => ({
  dayPrice, extraDayPrice, deposit: 100_000, quantityGroup: group ? { key: group, tiers } : null,
});
const quote = (days: number, units: UnitPrice[], durationDiscounts = rental.durationDiscounts) =>
  buildQuote({ days, units, rental: { ...rental, durationDiscounts }, deliveryAmount: 0 });

describe("quantity prices «Чим більше — тим вигідніше» (D-060)", () => {
  it("exact rows of the owner's table; one costume always costs its card price", () => {
    expect([1, 2, 3, 4].map((q) => quantityDayPrice(TABLE, q, q * 50_000))).toEqual([50_000, 90_000, 120_000, 140_000]);
    expect(quantityDayPrice(TABLE, 1, 70_000)).toBe(70_000);
    expect(quantityDayPrice([{ quantity: 1, dayPrice: 50_000 }], 1, 70_000)).toBe(50_000); // pure function; such rows are refused on input
  });

  it("beyond the table: the nearest row + each further costume at its regular price", () => {
    expect(quantityDayPrice(TABLE, 5, 250_000)).toBe(190_000); // 1400 + 500
    expect(quantityDayPrice(TABLE, 6, 300_000)).toBe(240_000); // 1400 + 2 × 500
  });

  it("gaps, below the first row, a row above the regular price, an empty table", () => {
    const gaps = [{ quantity: 3, dayPrice: 120_000 }, { quantity: 5, dayPrice: 180_000 }];
    expect(quantityDayPrice(gaps, 2, 100_000)).toBe(100_000); // below the first row → regular
    expect(quantityDayPrice(gaps, 4, 200_000)).toBe(170_000); // row «3» + one more at 500
    expect(quantityDayPrice(gaps, 5, 250_000)).toBe(180_000);
    expect(quantityDayPrice([{ quantity: 2, dayPrice: 120_000 }], 2, 100_000)).toBe(100_000); // never above regular
    expect(quantityDayPrice([], 4, 200_000)).toBe(200_000);
  });

  it("quote: 4 costumes of one category → 1400 per day, the discount is shown separately", () => {
    const q = quote(1, [unit(50_000), unit(50_000), unit(50_000), unit(50_000)]);
    expect(q).toMatchObject({ rentSubtotal: 200_000, quantityDiscountAmount: 60_000, discountAmount: 60_000, rentAmount: 140_000 });
    expect(q.quantityDiscounts).toEqual([
      { key: "inflatable", quantity: 4, regularDayPrice: 200_000, dayPrice: 140_000, amount: 60_000, tiers: TABLE },
    ]);
    expect(q.totalDue).toBe(140_000 + 4 * 100_000); // deposit is separate and not discounted
  });

  it("only costumes of the same category count together; others keep their price", () => {
    const other = [{ quantity: 2, dayPrice: 1_000 }];
    const q = quote(1, [unit(50_000), unit(50_000), unit(70_000, "other", other), unit(80_000, null)]);
    // inflatable 2 → 900 (−100); «other» has 1 costume → no row; the costume without a category → regular.
    expect(q.quantityDiscountAmount).toBe(10_000);
    expect(q.rentAmount).toBe(90_000 + 70_000 + 80_000);
  });

  it("mixed regular prices and multi-day rent with an extra-day price", () => {
    expect(quote(1, [unit(50_000), unit(60_000)]).quantityDiscountAmount).toBe(20_000); // 1100 → 900
    // 3 days: each 500 + 2 × 300 = 1100; group 2200 × (900 / 1000) = 1980.
    const q = quote(3, [unit(50_000, "inflatable", TABLE, 30_000), unit(50_000, "inflatable", TABLE, 30_000)]);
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
    expect(snapshotQuantityGroups(JSON.parse(JSON.stringify(q))).get("inflatable")).toEqual(TABLE);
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

  async function inflatableSetup() {
    const owner = await makeOwner();
    await configure(owner);
    const cat = (await createCategory(owner, { name: { uk: "Надувні костюми" }, isPublished: true, quantityPrices: [...TABLE].reverse() }))!;
    const mouse = await makeCostume(owner, { units: 2, inflatable: true, dayPrice: 50_000 });
    const dino = await makeCostume(owner, { units: 2, inflatable: true, dayPrice: 50_000 });
    await db().product.updateMany({ where: { id: { in: [mouse.product.id, dino.product.id] } }, data: { categoryId: cat.id } });
    return { owner, cat, mouse, dino };
  }

  it("category: auto slug, sorted table, validation, owner only", async () => {
    const { owner, cat } = await inflatableSetup();
    expect(cat.slug).toBe("naduvni-kostiumy");
    expect(cat.quantityPrices).toEqual(TABLE);
    const again = (await createCategory(owner, { name: { uk: "Надувні костюми" } }))!;
    expect(again.slug).toBe("naduvni-kostiumy-2");
    expect(again.quantityPrices).toEqual([]);
    await expectDomainError(createCategory(owner, { slug: "naduvni-kostiumy", name: { uk: "Інші" } }), "CONFLICT");
    const dup = [{ quantity: 2, dayPrice: 90_000 }, { quantity: 2, dayPrice: 80_000 }];
    await expectDomainError(updateCategory(owner, { categoryId: cat.id, quantityPrices: dup }), "VALIDATION");
    await expectDomainError(updateCategory(owner, { categoryId: cat.id, quantityPrices: [{ quantity: 1, dayPrice: 50_000 }] }), "VALIDATION");
    await expectDomainError(updateCategory(owner, { categoryId: cat.id, quantityPrices: [{ quantity: 2, dayPrice: 0 }] }), "VALIDATION");
    const tooMany = Array.from({ length: 31 }, (_, i) => ({ quantity: i + 2, dayPrice: 1 }));
    await expectDomainError(updateCategory(owner, { categoryId: cat.id, quantityPrices: tooMany }), "VALIDATION");
    await expectDomainError(updateCategory(owner, { categoryId: "00000000-0000-4000-8000-000000000000", isPublished: false }), "NOT_FOUND");
    const staff = await makeStaff();
    await expectDomainError(createCategory(staff, { name: { uk: "Чужа" } }), "FORBIDDEN");
    await expectDomainError(updateCategory(staff, { categoryId: cat.id, quantityPrices: [] }), "FORBIDDEN");
    await expectDomainError(listCategoriesForAdmin(staff), "FORBIDDEN");

    const updated = await updateCategory(owner, { categoryId: cat.id, quantityPrices: [{ quantity: 5, dayPrice: 160_000 }, ...TABLE] });
    expect(updated.quantityPrices).toEqual([...TABLE, { quantity: 5, dayPrice: 160_000 }]);
    const audit = await db().auditLog.findFirstOrThrow({ where: { action: "category.update", success: true } });
    expect(audit.entityId).toBe(cat.id);
    // The staff attempt is refused and logged as such.
    expect(await db().auditLog.count({ where: { action: "category.update", success: false } })).toBe(1);
    const list = await listCategoriesForAdmin(owner);
    expect(list.find((c) => c.id === cat.id)).toMatchObject({ products: 2, dayPrices: [50_000], quantityPrices: [...TABLE, { quantity: 5, dayPrice: 160_000 }] });
  });

  it("the costume card shows the category table; a costume without a category shows none", async () => {
    const { owner, mouse } = await inflatableSetup();
    const card = await getProductBySlug(mouse.product.slug);
    expect(card?.quantityPrices).toEqual(TABLE);
    expect(card?.category).toMatchObject({ slug: "naduvni-kostiumy", name: { uk: "Надувні костюми" } });
    const plain = await makeCostume(owner);
    expect((await getProductBySlug(plain.product.slug))?.quantityPrices).toEqual([]);
  });

  it("mouse ×2 + dino ×2 of one category = 4 costumes → 1400 per day: estimate, booking, ledger, snapshot", async () => {
    const { cat, mouse, dino } = await inflatableSetup();
    const items = [{ variantId: mouse.variant(), quantity: 2 }, { variantId: dino.variant(), quantity: 2 }];
    const check = await checkAvailability(
      { items, deliveryMethod: "PICKUP", pickupAt: "2026-12-10T10:00", returnAt: "2026-12-12T10:00" }, { now: NOW },
    );
    expect(check.estimate).toMatchObject({ billableDays: 2, rentSubtotal: 400_000, quantityDiscountAmount: 120_000, rentAmount: 280_000 });

    const { bookingId } = await book(await makeCustomer(), pickupBooking(mouse.variant(), { items }));
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ billableDays: 2, rentAmount: 280_000, discountAmount: 120_000 });
    const charge = await db().ledgerEntry.findFirstOrThrow({ where: { bookingId, type: "RENT_CHARGE" } });
    expect(charge.amount).toBe(280_000);
    const snap = b.pricingSnapshot as { quantityDiscounts: Array<{ key: string; quantity: number; dayPrice: number }> };
    expect(snap.quantityDiscounts).toEqual([expect.objectContaining({ key: cat.id, quantity: 4, dayPrice: 140_000, tiers: TABLE })]);
  });

  it("composition change re-prices with the table; a date change keeps the booking-time table", async () => {
    const { owner, cat, mouse, dino } = await inflatableSetup();
    const items = [{ variantId: mouse.variant(), quantity: 2 }, { variantId: dino.variant(), quantity: 2 }];
    const { bookingId } = await book(await makeCustomer(), pickupBooking(mouse.variant(), { items }));

    // 3 costumes instead of 4 → 1200 per day × 2 days.
    const changed = await changeBookingItems(owner, { bookingId, items: [items[0]!, { variantId: dino.variant(), quantity: 1 }] }, { now: NOW });
    expect(changed).toMatchObject({ rentAmount: 240_000, rentDiff: -40_000 });

    // The owner changes the table later: the existing booking keeps its prices when the dates move.
    await updateCategory(owner, { categoryId: cat.id, quantityPrices: [] });
    const moved = await changeBookingDates(owner, { bookingId, pickupAt: "2026-12-14T10:00", returnAt: "2026-12-17T10:00" }, { now: NOW });
    expect(moved).toMatchObject({ billableDays: 3, rentAmount: 360_000, rentDiff: 120_000 });
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ rentAmount: 360_000, discountAmount: 90_000 });
  });
});

describe("panel API /api/admin/categories (D-060)", () => {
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

  it("owner creates a category by name and edits its table; staff cannot", async () => {
    const owner = await makeOwner();
    const acc = await createStaffAccount(owner, { name: "Ірина", role: "STAFF" });
    await loginStaff(BigInt(STAFF_ID), acc.login, acc.password);

    const created = await categoriesRoute.POST(req("/api/admin/categories", OWNER_ID, "POST", { name: { uk: "Надувні" }, isPublished: true }));
    expect(created.status).toBe(201);
    const { category } = await created.json();
    expect(category).toMatchObject({ slug: "naduvni", isPublished: true, quantityPrices: [] });

    const patched = await categoryRoute.PATCH(req(`/api/admin/categories/${category.id}`, OWNER_ID, "PATCH", { quantityPrices: TABLE }), ctx(category.id));
    expect(patched.status).toBe(200);
    const list = await (await categoriesRoute.GET(req("/api/admin/categories", OWNER_ID))).json();
    expect(list.categories).toEqual([expect.objectContaining({ id: category.id, products: 0, quantityPrices: TABLE })]);

    const bad = await categoryRoute.PATCH(
      req(`/api/admin/categories/${category.id}`, OWNER_ID, "PATCH", { quantityPrices: [{ quantity: 2, dayPrice: 1 }, { quantity: 2, dayPrice: 2 }] }),
      ctx(category.id),
    );
    expect(bad.status).toBe(400);
    const denied = await categoryRoute.PATCH(req(`/api/admin/categories/${category.id}`, STAFF_ID, "PATCH", { quantityPrices: [] }), ctx(category.id));
    expect(denied.status).toBe(403);
    expect((await categoriesRoute.GET(req("/api/admin/categories", STAFF_ID))).status).toBe(403);
    const after = await db().category.findUniqueOrThrow({ where: { id: category.id } });
    expect(after.quantityPrices).toEqual(TABLE);
  });
});
