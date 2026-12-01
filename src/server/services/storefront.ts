import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { Locale } from "@/generated/prisma/enums";
import { addDays, dbDateToLocal, diffDays, isLocalDate, kyivDateOf } from "@/lib/dates";
import { getPrisma } from "@/server/db/client";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { dailyFreeUnits } from "./availability";
import { getCustomerPhotos } from "./media";
import { pickupSlots, scheduleConfigured } from "./pickup-schedule";
import { getSettings, requireBookingRules } from "./settings";
import { getStorage } from "@/server/integrations/storage";
import { getTexts, PUBLIC_TEXT_KEYS } from "./texts";
import { PRE_HANDOVER } from "./booking/status";
import { parseQuantityTiers } from "./pricing";
import { cardPaymentFor, cardPaymentsAvailable } from "./payments";

/** Customer-facing read models for the Mini App (stage 3). Only published data, no internals. */

/**
 * Public URL of a stored photo: a public bucket / CDN (MEDIA_PUBLIC_BASE_URL) if configured, otherwise the
 * app's own /api/media route (private Railway bucket, D-059); null while no storage is connected.
 */
export function mediaUrl(storageKey: string): string | null {
  const appBase = process.env.APP_BASE_URL;
  const base = process.env.MEDIA_PUBLIC_BASE_URL || (getStorage() && appBase ? `${appBase.replace(/\/$/, "")}/api/media` : null);
  return base ? `${base.replace(/\/$/, "")}/${storageKey.split("/").map(encodeURIComponent).join("/")}` : null;
}

export async function listCategories() {
  return getPrisma().category.findMany({
    where: { isPublished: true },
    select: { id: true, slug: true, name: true, parentId: true },
    orderBy: [{ sortOrder: "asc" }, { slug: "asc" }],
  });
}

export const productListQuery = z.object({
  q: z.string().trim().max(100).optional(),
  category: z.string().trim().max(100).optional(),
  kind: z.enum(["COSTUME", "ACCESSORY"]).optional(),
  inflatable: z.enum(["true", "false"]).optional(),
  size: z.string().trim().max(40).optional(),
  minPrice: z.coerce.number().int().min(0).optional(),
  maxPrice: z.coerce.number().int().min(0).optional(),
});

/** Catalog list. TODO(later): server pagination once the catalog grows beyond a few hundred items. */
export async function listProducts(raw: z.input<typeof productListQuery>) {
  const query = parseInput(productListQuery, raw);
  const db = getPrisma();
  let ids: string[] | undefined;
  if (query.q) {
    const like = `%${query.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM "Product"
      WHERE status = 'PUBLISHED' AND (
        name->>'uk' ILIKE ${like} OR name->>'ru' ILIKE ${like} OR sku ILIKE ${like} OR
        description->>'uk' ILIKE ${like} OR description->>'ru' ILIKE ${like})`;
    ids = rows.map((r) => r.id);
  }
  const where: Prisma.ProductWhereInput = {
    status: "PUBLISHED",
    ...(ids ? { id: { in: ids } } : {}),
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.inflatable ? { isInflatable: query.inflatable === "true" } : {}),
    ...(query.category ? { category: { slug: query.category, isPublished: true } } : {}),
    ...(query.size ? { variants: { some: { sizeLabel: query.size, isActive: true } } } : {}),
  };
  const products = await db.product.findMany({
    where,
    include: CARD_INCLUDE,
    orderBy: [{ isRecommended: "desc" }, { createdAt: "desc" }],
    take: 300,
  });
  return toProductCards(products)
    .filter((p) => (query.minPrice === undefined || p.priceFrom >= query.minPrice) && (query.maxPrice === undefined || p.priceFrom <= query.maxPrice));
}

/** What a catalog card needs (the list, collections «Підбірки», the bot's «Новинки»). */
export const CARD_INCLUDE = {
  variants: { where: { isActive: true }, orderBy: { sortOrder: "asc" } },
  photos: { where: { isVisible: true }, include: { originalAsset: true, processedAsset: true }, orderBy: [{ isCover: "desc" }, { sortOrder: "asc" }], take: 1 },
  category: { select: { slug: true, name: true } },
} satisfies Prisma.ProductInclude;
type CardProduct = Prisma.ProductGetPayload<{ include: typeof CARD_INCLUDE }>;

export function toProductCards(products: CardProduct[]) {
  return products
    // Published costumes always have a price (database rule); the filter only makes it visible to the types.
    .filter((p): p is CardProduct & { dayPrice: number; deposit: number } => p.dayPrice !== null && p.deposit !== null)
    .map((p) => {
      const prices = p.variants.map((v) => v.dayPrice ?? p.dayPrice);
      const cover = p.photos[0];
      // Customers see the processed photo only once the owner approved it (D-002).
      const coverAsset = cover && cover.approvalStatus === "APPROVED" && cover.processedAsset ? cover.processedAsset : cover?.originalAsset;
      return {
        id: p.id,
        slug: p.slug,
        name: p.name,
        kind: p.kind,
        isInflatable: p.isInflatable,
        isRecommended: p.isRecommended,
        category: p.category,
        priceFrom: prices.length ? Math.min(...prices) : p.dayPrice,
        deposit: p.deposit,
        /** Price to buy one piece (D-066); null = rent only. */
        salePrice: p.salePrice,
        sizes: p.variants.map((v) => v.sizeLabel),
        coverUrl: coverAsset ? mediaUrl(coverAsset.storageKey) : null,
        /** Storage key of the cover, for the bot's photo cards. */
        coverKey: coverAsset?.storageKey ?? null,
      };
    });
}
export type ProductCard = ReturnType<typeof toProductCards>[number];

export async function getProductBySlug(slug: string) {
  const db = getPrisma();
  const p = await db.product.findFirst({
    where: { slug, status: "PUBLISHED" },
    include: {
      category: { select: { slug: true, name: true } },
      variants: { where: { isActive: true }, orderBy: { sortOrder: "asc" } },
      kitComponents: { orderBy: { sortOrder: "asc" } },
      attributeValues: { include: { attribute: true } },
      accessories: {
        include: { accessory: { include: { variants: { where: { isActive: true }, orderBy: { sortOrder: "asc" } } } } },
        orderBy: { sortOrder: "asc" },
      },
    },
  });
  if (!p) throw new DomainError("NOT_FOUND", "Costume not found");
  const photos = (await getCustomerPhotos(p.id)).map((ph) => ({ id: ph.photoId, url: mediaUrl(ph.storageKey), isCover: ph.isCover }));
  return {
    id: p.id,
    slug: p.slug,
    sku: p.sku,
    kind: p.kind,
    isInflatable: p.isInflatable,
    name: p.name,
    description: p.description,
    color: p.color,
    careInstructions: p.careInstructions,
    category: p.category,
    /** «Чим більше — тим вигідніше» (D-060): this costume's table from 2 pieces; 1 piece = dayPrice. */
    quantityPrices: parseQuantityTiers(p.quantityPrices),
    dayPrice: p.dayPrice,
    extraDayPrice: p.extraDayPrice,
    deposit: p.deposit,
    /** «Завдаток» per piece, paid when ordering (D-063). */
    prepayment: p.prepayment,
    /** Price to buy one piece (D-066); null = this costume is for rent only. */
    salePrice: p.salePrice,
    minDays: p.minDays,
    maxDays: p.maxDays,
    videoUrl: p.videoUrl,
    photos,
    variants: p.variants.map((v) => ({
      id: v.id, sizeLabel: v.sizeLabel, heightMinCm: v.heightMinCm, heightMaxCm: v.heightMaxCm, ageCategory: v.ageCategory,
      dayPrice: v.dayPrice ?? p.dayPrice, extraDayPrice: v.extraDayPrice ?? p.extraDayPrice, deposit: v.deposit ?? p.deposit,
    })),
    kit: p.kitComponents.map((k) => ({ name: k.name, isRequired: k.isRequired, quantity: k.quantity })),
    attributes: p.attributeValues.map((a) => ({
      code: a.attribute.code, name: a.attribute.name, valueType: a.attribute.valueType, options: a.attribute.options, value: a.value,
    })),
    accessories: p.accessories
      .filter((a) => a.accessory.status === "PUBLISHED")
      .map((a) => ({
        productId: a.accessory.id, slug: a.accessory.slug, name: a.accessory.name,
        dayPrice: a.accessory.dayPrice, deposit: a.accessory.deposit, isRecommended: a.isRecommended,
        variants: a.accessory.variants.map((v) => ({ id: v.id, sizeLabel: v.sizeLabel, dayPrice: v.dayPrice ?? a.accessory.dayPrice, deposit: v.deposit ?? a.accessory.deposit })),
      })),
  };
}

export const variantCalendarQuery = z
  .object({ from: z.string().refine(isLocalDate), to: z.string().refine(isLocalDate) })
  .refine((q) => q.from <= q.to && diffDays(q.from, q.to) <= 92, { message: "Range up to 93 days" });

/** Day-by-day free units of the given variants (all must be published) for the date picker. */
export async function availabilityCalendar(variantIds: string[], raw: z.input<typeof variantCalendarQuery>, now = new Date()) {
  const q = parseInput(variantCalendarQuery, raw);
  const ids = parseInput(z.array(z.uuid()).min(1).max(30), variantIds);
  const variants = await getPrisma().productVariant.findMany({
    where: { id: { in: ids }, isActive: true, product: { status: "PUBLISHED" } },
    include: { product: { select: { isInflatable: true } } },
  });
  if (variants.length !== new Set(ids).size) throw new DomainError("NOT_FOUND", "Costume or size not found");
  const today = kyivDateOf(now);
  const from = q.from < today ? today : q.from;
  if (from > q.to) return { days: [] };
  const perVariant = await Promise.all(
    variants.map((v) => dailyFreeUnits(getPrisma(), { variantId: v.id, isInflatable: v.product.isInflatable, from, to: q.to })),
  );
  const days = perVariant[0]!.map((d, i) => ({
    date: d.date,
    // A day is free for the order when every variant has a free unit that day.
    free: perVariant.every((rows) => (rows[i]?.free ?? 0) > 0),
  }));
  return { days };
}

/** Settings the Mini App needs; tells honestly what is not configured yet. */
export async function getPublicSettings(locale: Locale = "uk") {
  const s = await getSettings();
  const can = (method: "PICKUP" | "NOVA_POSHTA") => {
    try {
      requireBookingRules(s, method);
      return true;
    } catch {
      return false;
    }
  };
  return {
    brand: s.brand.name,
    currency: "UAH",
    timeZone: "Europe/Kyiv",
    rental: { dayMode: s.rental.dayMode, durationDiscounts: s.rental.durationDiscounts },
    prepayment: s.prepayment,
    /** Card payment in the Mini App (monobank, D-064): only when the acquiring is connected. */
    payments: { card: cardPaymentsAvailable() },
    reminders: s.notifications.returnReminderHours,
    pickup: {
      available: can("PICKUP") && scheduleConfigured(s.pickup),
      address: s.pickup.address,
      instructions: s.pickup.instructions,
      weekdays: s.pickup.weekdays,
      openTime: s.pickup.openTime,
      closeTime: s.pickup.closeTime,
      slotMinutes: s.pickup.slotMinutes,
    },
    novaPoshta: {
      available: can("NOVA_POSHTA"),
      outboundTransitDays: s.novaPoshta.outboundTransitDays,
      returnTransitDays: s.novaPoshta.returnTransitDays,
    },
    texts: await getTexts(PUBLIC_TEXT_KEYS, locale),
  };
}

export async function getPickupSlots(date: string, now = new Date()) {
  if (!isLocalDate(date)) throw new DomainError("VALIDATION", "Expected YYYY-MM-DD");
  const s = await getSettings();
  return { date, slots: pickupSlots(s.pickup, date, now) };
}

const bookingListSelect = {
  id: true, number: true, kind: true, status: true, paymentStatus: true, depositStatus: true, deliveryMethod: true,
  startDate: true, endDate: true, pickupAt: true, returnAt: true, totalDue: true, rentAmount: true,
  depositAmount: true, prepaymentAmount: true, saleAmount: true, checkoutGroupId: true, createdAt: true,
  items: { where: { isActive: true }, select: { quantity: true, product: { select: { name: true, slug: true } }, variant: { select: { sizeLabel: true } } } },
} satisfies Prisma.BookingSelect;

function serializeDates<T extends { startDate: Date; endDate: Date }>(b: T) {
  return { ...b, startDate: dbDateToLocal(b.startDate), endDate: dbDateToLocal(b.endDate) };
}

export async function listMyBookings(customerId: string) {
  const rows = await getPrisma().booking.findMany({
    where: { customerId },
    select: bookingListSelect,
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return rows.map(serializeDates);
}

/** Booking card for its owner only (other customers get NOT_FOUND). */
export async function getMyBooking(customerId: string, bookingId: string) {
  const id = parseInput(z.uuid(), bookingId);
  const b = await getPrisma().booking.findFirst({
    where: { id, customerId },
    select: {
      ...bookingListSelect,
      billableDays: true, discountAmount: true, feesAmount: true, deliveryAmount: true, holdExpiresAt: true, returnDeadline: true,
      contactName: true, contactPhone: true, comment: true, cancelReason: true, pricingSnapshot: true,
      delivery: {
        select: {
          method: true, status: true, returnStatus: true, recipientName: true, city: true, warehouse: true,
          pickupAddress: true, pickupInstructions: true,
          waybills: { where: { isActive: true }, select: { direction: true, number: true, trackingStatus: true } },
        },
      },
      statusHistory: { select: { toStatus: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      notifications: {
        where: { channel: "TELEGRAM_CLIENT_BOT" },
        select: { templateKey: true, status: true, createdAt: true, sentAt: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!b) throw new DomainError("NOT_FOUND", "Booking not found");
  const cardPayment = await cardPaymentFor({ id: b.id, status: b.status, prepaymentAmount: b.prepaymentAmount, depositAmount: b.depositAmount });
  return { ...serializeDates(b), canCancel: PRE_HANDOVER.includes(b.status), cardPayment };
}

/** Date window helper for the UI: today … today + N days (Kyiv). */
export function defaultCalendarWindow(now = new Date(), days = 62) {
  const from = kyivDateOf(now);
  return { from, to: addDays(from, days) };
}
