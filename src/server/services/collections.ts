import { z } from "zod";
import { getPrisma } from "@/server/db/client";
import { withTransaction } from "@/server/db/tx";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { slugify } from "@/lib/translit";
import { audit } from "./audit";
import { CARD_INCLUDE, mediaUrl, toProductCards, type ProductCard } from "./storefront";

/**
 * «Підбірки» of the client catalog (D-073, owner 01.12.2026). Carousels above the catalog:
 * - the owner's own (e.g. «🎄 Новий рік»): made and filled in the panel, shown in the owner's order;
 * - ⭐ Рекомендуємо: costumes with «Показувати в рекомендаціях» ticked;
 * - ✨ Новинки: published in the last NEW_DAYS days, newest first; hidden while it would be the whole
 *   catalog (right after launch everything is new and the list below already shows it);
 * - 🔥 Популярне: booked most often in the last POPULAR_DAYS days; shown from two such costumes on, so it
 *   is never made up.
 * Only published costumes; empty collections are not shown.
 */
export const NEW_DAYS = 30;
export const POPULAR_DAYS = 90;
const PER_COLLECTION = 12;
const DAY_MS = 86_400_000;

export type StorefrontCollection = {
  key: string;
  kind: "OWN" | "RECOMMENDED" | "NEW" | "POPULAR";
  name: unknown;
  emoji: string | null;
  products: ProductCard[];
};

const published = { status: "PUBLISHED" as const };

/** Newest costumes first (by first publication): «Новинки» here and in the client bot. */
export async function newestProducts(limit: number, since?: Date) {
  const rows = await getPrisma().product.findMany({
    where: { ...published, ...(since ? { publishedAt: { gte: since } } : {}) },
    include: CARD_INCLUDE,
    orderBy: [{ publishedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    take: limit,
  });
  return toProductCards(rows);
}

export async function listStorefrontCollections(now = new Date()): Promise<StorefrontCollection[]> {
  const db = getPrisma();
  const total = await db.product.count({ where: published });
  if (total === 0) return [];
  const out: StorefrontCollection[] = [];

  const own = await db.collection.findMany({
    where: { isActive: true },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    include: {
      products: {
        where: { product: published },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        take: PER_COLLECTION,
        include: { product: { include: CARD_INCLUDE } },
      },
    },
  });
  for (const c of own) {
    const products = toProductCards(c.products.map((cp) => cp.product));
    if (products.length) out.push({ key: `c:${c.slug}`, kind: "OWN", name: c.name, emoji: c.emoji, products });
  }

  const recommended = toProductCards(
    await db.product.findMany({
      where: { ...published, isRecommended: true },
      include: CARD_INCLUDE,
      orderBy: [{ publishedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      take: PER_COLLECTION,
    }),
  );
  if (recommended.length) out.push({ key: "recommended", kind: "RECOMMENDED", name: null, emoji: "⭐", products: recommended });

  // Count every new costume, not only the PER_COLLECTION shown: with 27 new of 27 the carousel would hold 12
  // and repeat the catalog below (owner 01.12.2026, D-076).
  const since = new Date(now.getTime() - NEW_DAYS * DAY_MS);
  const freshCount = await db.product.count({ where: { ...published, publishedAt: { gte: since } } });
  if (freshCount > 0 && freshCount < total) {
    const fresh = await newestProducts(PER_COLLECTION, since);
    if (fresh.length) out.push({ key: "new", kind: "NEW", name: null, emoji: "✨", products: fresh });
  }

  const counts = await db.bookingItem.groupBy({
    by: ["productId"],
    where: { isActive: true, booking: { createdAt: { gte: new Date(now.getTime() - POPULAR_DAYS * DAY_MS) }, status: { not: "CANCELLED" } } },
    _count: { _all: true },
  });
  const ranked = counts.sort((a, b) => b._count._all - a._count._all).slice(0, PER_COLLECTION).map((c) => c.productId);
  if (ranked.length >= 2) {
    const rows = await db.product.findMany({ where: { ...published, id: { in: ranked } }, include: CARD_INCLUDE });
    const popular = toProductCards(rows).sort((a, b) => ranked.indexOf(a.id) - ranked.indexOf(b.id));
    if (popular.length >= 2) out.push({ key: "popular", kind: "POPULAR", name: null, emoji: "🔥", products: popular });
  }
  return out;
}

// ───────────────────────────── Panel (owner) ─────────────────────────────

export async function listCollectionsAdmin(actor: Actor) {
  await authorize(actor, Permission.CATALOG_MANAGE, "collection.list");
  const db = getPrisma();
  const [collections, products] = await Promise.all([
    db.collection.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      include: { products: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { productId: true } } },
    }),
    db.product.findMany({
      where: { status: { not: "ARCHIVED" } },
      orderBy: [{ status: "desc" }, { createdAt: "desc" }],
      select: {
        id: true, sku: true, name: true, status: true, isRecommended: true,
        photos: { where: { isCover: true }, take: 1, include: { originalAsset: true, processedAsset: true } },
      },
    }),
  ]);
  return {
    collections: collections.map((c) => ({
      id: c.id, slug: c.slug, name: c.name, emoji: c.emoji, isActive: c.isActive, productIds: c.products.map((p) => p.productId),
    })),
    products: products.map((p) => {
      const cover = p.photos[0];
      const asset = cover && cover.approvalStatus === "APPROVED" && cover.processedAsset ? cover.processedAsset : cover?.originalAsset;
      return { id: p.id, sku: p.sku, name: p.name, status: p.status, isRecommended: p.isRecommended, coverUrl: asset ? mediaUrl(asset.storageKey) : null };
    }),
  };
}

export const createCollectionInput = z.object({
  name: z.string().trim().min(2).max(60),
  emoji: z.string().trim().max(8).nullable().optional(),
});

export async function createCollection(actor: Actor, raw: z.input<typeof createCollectionInput>) {
  const input = parseInput(createCollectionInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "collection.create");
  return withTransaction(async (tx) => {
    const base = slugify(input.name, "collection");
    let slug = base;
    for (let i = 2; await tx.collection.findUnique({ where: { slug } }); i++) slug = `${base}-${i}`;
    const last = await tx.collection.findFirst({ orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
    const collection = await tx.collection.create({
      data: { slug, name: { uk: input.name }, emoji: input.emoji || null, sortOrder: (last?.sortOrder ?? -1) + 1 },
    });
    await audit(tx, actor, "collection.create", { type: "Collection", id: collection.id }, { name: input.name });
    return collection;
  });
}

export const updateCollectionInput = z.object({
  collectionId: z.uuid(),
  name: z.string().trim().min(2).max(60).optional(),
  emoji: z.string().trim().max(8).nullable().optional(),
  isActive: z.boolean().optional(),
  /** The full list of costumes in the collection, in order (replaces the previous one). */
  productIds: z.array(z.uuid()).max(200).optional(),
});

export async function updateCollection(actor: Actor, raw: z.input<typeof updateCollectionInput>) {
  const input = parseInput(updateCollectionInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "collection.update");
  return withTransaction(async (tx) => {
    const current = await tx.collection.findUnique({ where: { id: input.collectionId } });
    if (!current) throw new DomainError("NOT_FOUND", "Collection not found");
    await tx.collection.update({
      where: { id: current.id },
      data: {
        ...(input.name !== undefined ? { name: { ...(current.name as object), uk: input.name } } : {}),
        ...(input.emoji !== undefined ? { emoji: input.emoji || null } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    if (input.productIds) {
      const ids = [...new Set(input.productIds)];
      if ((await tx.product.count({ where: { id: { in: ids } } })) !== ids.length) throw new DomainError("VALIDATION", "Unknown costume");
      await tx.collectionProduct.deleteMany({ where: { collectionId: current.id, productId: { notIn: ids } } });
      for (const [i, productId] of ids.entries()) {
        await tx.collectionProduct.upsert({
          where: { collectionId_productId: { collectionId: current.id, productId } },
          create: { collectionId: current.id, productId, sortOrder: i },
          update: { sortOrder: i },
        });
      }
    }
    const { collectionId: _id, ...changes } = input;
    void _id;
    await audit(tx, actor, "collection.update", { type: "Collection", id: current.id }, changes);
    return { ok: true };
  });
}

/** The owner's order of collections on the catalog page: all ids, top first. */
export async function reorderCollections(actor: Actor, raw: { ids: string[] }) {
  const { ids } = parseInput(z.object({ ids: z.array(z.uuid()).min(1).max(100) }), raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "collection.order");
  return withTransaction(async (tx) => {
    if ((await tx.collection.count()) !== new Set(ids).size || (await tx.collection.count({ where: { id: { in: ids } } })) !== ids.length) {
      throw new DomainError("VALIDATION", "List every collection once");
    }
    for (const [i, id] of ids.entries()) await tx.collection.update({ where: { id }, data: { sortOrder: i } });
    await audit(tx, actor, "collection.order", { type: "Collection", id: ids[0]! }, { ids });
    return { ok: true };
  });
}
