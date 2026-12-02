import { z } from "zod";
import { getPrisma } from "@/server/db/client";
import { withTransaction } from "@/server/db/tx";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { imageProcessingStatus } from "@/server/integrations/image-processing";
import { parseInput } from "@/server/validation";
import { audit } from "./audit";
import { localized } from "./catalog";
import { mediaUrl } from "./storefront";
import { parseQuantityTiers } from "./pricing";

/** Owner Mini App read models and catalog edits beyond create/update (stage 6B). */

export async function listProductsForAdmin(actor: Actor) {
  await authorize(actor, Permission.CATALOG_MANAGE, "admin.catalog_list");
  const products = await getPrisma().product.findMany({
    include: {
      variants: { where: { isActive: true }, select: { sizeLabel: true } },
      units: { select: { state: true } },
      photos: { where: { isCover: true }, include: { originalAsset: true, processedAsset: true }, take: 1 },
    },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
  });
  return products.map((p) => {
    const cover = p.photos[0];
    const asset = cover?.approvalStatus === "APPROVED" && cover.processedAsset ? cover.processedAsset : cover?.originalAsset;
    return {
      id: p.id, sku: p.sku, name: p.name, status: p.status, kind: p.kind, isInflatable: p.isInflatable,
      dayPrice: p.dayPrice, deposit: p.deposit, prepayment: p.prepayment, salePrice: p.salePrice, sizes: p.variants.map((v) => v.sizeLabel),
      units: p.units.length, unitsAvailable: p.units.filter((u) => u.state === "AVAILABLE").length,
      /** «Загальна кількість» (owner 01.12.2026, D-088): pieces we own — not written off, not sold. */
      stock: p.units.filter((u) => u.state !== "RETIRED" && u.state !== "SOLD").length,
      coverUrl: asset ? mediaUrl(asset.storageKey) : null,
    };
  });
}

export async function getProductForAdmin(actor: Actor, productId: string) {
  await authorize(actor, Permission.CATALOG_MANAGE, "admin.catalog_view");
  const id = parseInput(z.uuid(), productId);
  const p = await getPrisma().product.findUnique({
    where: { id },
    include: {
      category: { select: { id: true, slug: true, name: true } },
      variants: { orderBy: { sortOrder: "asc" } },
      kitComponents: { orderBy: { sortOrder: "asc" } },
      units: { orderBy: { inventoryNumber: "asc" }, include: { variant: { select: { sizeLabel: true } } } },
      photos: { orderBy: [{ isCover: "desc" }, { sortOrder: "asc" }], include: { originalAsset: true, processedAsset: true } },
    },
  });
  if (!p) throw new DomainError("NOT_FOUND", "Product not found");
  return {
    ...p,
    quantityPrices: parseQuantityTiers(p.quantityPrices),
    photoProcessing: imageProcessingStatus(),
    photos: p.photos.map((ph) => ({
      id: ph.id, isCover: ph.isCover, isVisible: ph.isVisible, sortOrder: ph.sortOrder, processingStatus: ph.processingStatus, approvalStatus: ph.approvalStatus,
      processingError: ph.processingError, heic: ph.originalAsset.mimeType === "image/heic",
      url: mediaUrl(ph.originalAsset.storageKey),
      processedUrl: ph.processedAsset ? mediaUrl(ph.processedAsset.storageKey) : null,
    })),
  };
}

export const setKitInput = z.object({
  productId: z.uuid(),
  items: z.array(z.object({ name: localized, isRequired: z.boolean().default(true), quantity: z.int().min(1).max(50).default(1) })).max(40),
});

/** Replaces the kit list (composition is descriptive; inspections store their own snapshot). */
export async function setKitComponents(actor: Actor, raw: z.input<typeof setKitInput>) {
  const input = parseInput(setKitInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "product.kit_set");
  return withTransaction(async (tx) => {
    await tx.kitComponent.deleteMany({ where: { productId: input.productId } });
    await tx.kitComponent.createMany({ data: input.items.map((k, i) => ({ ...k, productId: input.productId, sortOrder: i })) });
    await audit(tx, actor, "product.kit_set", { type: "Product", id: input.productId }, { count: input.items.length });
  });
}

export async function listCategoriesForAdmin(actor: Actor) {
  await authorize(actor, Permission.CATALOG_MANAGE, "admin.categories");
  const rows = await getPrisma().category.findMany({
    orderBy: [{ sortOrder: "asc" }, { slug: "asc" }],
    include: { _count: { select: { products: true } } },
  });
  // The old category table (unused since D-060 was corrected) is not sent to the panel.
  return rows.map(({ _count, quantityPrices: _unused, ...c }) => {
    void _unused;
    return { ...c, products: _count.products };
  });
}
