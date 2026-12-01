import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/server/db/client";
import { isUniqueViolation, withTransaction } from "@/server/db/tx";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { parseInput } from "@/server/validation";
import { slugify } from "@/lib/translit";

/** Catalog: categories, products (costumes and accessories), variants, kits, attributes (SPEC §4). */

export const localized = z.object({ uk: z.string().trim().min(1), ru: z.string().trim().min(1).optional() });
const slug = z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lowercase-latin-slug");
const kopecks = z.int().min(0);

function uniqueToConflict(error: unknown, what: string): never {
  if (isUniqueViolation(error)) throw new DomainError("CONFLICT", `${what} already exists`);
  throw error;
}

/**
 * «Чим більше — тим вигідніше» (D-060): up to 30 rows «N of this costume → total price per day», one per N.
 * N ≥ 2: one costume is the card's dayPrice.
 */
export const quantityPricesInput = z
  .array(z.object({ quantity: z.int().min(2).max(100), dayPrice: z.int().min(1).max(100_000_000) }))
  .max(30)
  .refine((rows) => new Set(rows.map((r) => r.quantity)).size === rows.length, "duplicate-quantity")
  .transform((rows) => [...rows].sort((a, b) => a.quantity - b.quantity));

export const createCategoryInput = z.object({
  /** Optional: made from the Ukrainian name when not given ("Надувні" → "naduvni"). */
  slug: slug.optional(),
  name: localized,
  parentId: z.uuid().optional(),
  sortOrder: z.int().default(0),
  isPublished: z.boolean().default(false),
});

export async function createCategory(actor: Actor, raw: z.input<typeof createCategoryInput>) {
  const input = parseInput(createCategoryInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "category.create");
  const base = input.slug ?? slugify(input.name.uk, "category");
  // An explicit slug must be unique; a generated one gets "-2", "-3"… when taken.
  for (let attempt = 1; ; attempt++) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`;
    try {
      return await withTransaction(async (tx) => {
        const category = await tx.category.create({
          data: { ...input, slug: candidate },
        });
        await audit(tx, actor, "category.create", { type: "Category", id: category.id });
        return category;
      });
    } catch (e) {
      if (input.slug || attempt >= 20 || !isUniqueViolation(e)) uniqueToConflict(e, "Category slug");
    }
  }
}

export const updateCategoryInput = z.object({
  categoryId: z.uuid(),
  name: localized.optional(),
  isPublished: z.boolean().optional(),
  sortOrder: z.int().optional(),
});

/** Owner edits a category: name, publication, order. */
export async function updateCategory(actor: Actor, raw: z.input<typeof updateCategoryInput>) {
  const { categoryId, ...data } = parseInput(updateCategoryInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "category.update");
  return withTransaction(async (tx) => {
    const exists = await tx.category.findUnique({ where: { id: categoryId }, select: { id: true } });
    if (!exists) throw new DomainError("NOT_FOUND", "Category not found");
    const category = await tx.category.update({ where: { id: categoryId }, data });
    await audit(tx, actor, "category.update", { type: "Category", id: categoryId }, data);
    return category;
  });
}

const variantInput = z
  .object({
    sizeLabel: z.string().trim().min(1).max(40),
    heightMinCm: z.int().min(30).max(250).optional(),
    heightMaxCm: z.int().min(30).max(250).optional(),
    ageCategory: z.string().max(40).optional(),
    dayPrice: kopecks.optional(),
    extraDayPrice: kopecks.optional(),
    deposit: kopecks.optional(),
    sortOrder: z.int().default(0),
  })
  .refine((v) => !v.heightMinCm || !v.heightMaxCm || v.heightMinCm <= v.heightMaxCm, {
    message: "heightMinCm must be ≤ heightMaxCm",
  });

const productFields = {
  sku: z.string().trim().min(2).max(40).transform((s) => s.toUpperCase()),
  slug,
  kind: z.enum(["COSTUME", "ACCESSORY"]).default("COSTUME"),
  isInflatable: z.boolean().default(false),
  /** null = no category: the panel sends null when «— без категорії —» is chosen. */
  categoryId: z.uuid().nullable().optional(),
  name: localized,
  description: localized.optional(),
  color: z.string().max(60).optional(),
  careInstructions: localized.optional(),
  dayPrice: kopecks,
  extraDayPrice: kopecks.optional(),
  /** «Чим більше — тим вигідніше» (D-060): 2, 3, 4… of this costume; 1 piece = dayPrice. */
  quantityPrices: quantityPricesInput.optional(),
  deposit: kopecks,
  /** «Завдаток» per piece, paid when ordering (D-063); independent of the price and the deposit. */
  prepayment: kopecks.max(100_000_000).optional(),
  /** Price to buy one piece (D-066), kopecks ≥ 1; null = not for sale (rent only). */
  salePrice: z.int().min(1).max(1_000_000_000).nullable().optional(),
  minDays: z.int().min(1).optional(),
  maxDays: z.int().min(1).optional(),
  bufferBeforeHours: z.int().min(0).max(24 * 60).optional(),
  bufferAfterHours: z.int().min(0).max(24 * 60).optional(),
  isRecommended: z.boolean().default(false),
  seoTitle: localized.optional(),
  seoDescription: localized.optional(),
  videoUrl: z.url().optional(),
  purchaseCost: kopecks.optional(),
};

export const createProductInput = z
  .object({
    ...productFields,
    /** One card, one or several sizes (stage 2, answer 5). */
    variants: z.array(variantInput).min(1).max(30),
    kit: z
      .array(z.object({ name: localized, isRequired: z.boolean().default(true), quantity: z.int().min(1).default(1) }))
      .default([]),
  })
  .refine((v) => !v.minDays || !v.maxDays || v.minDays <= v.maxDays, { message: "minDays must be ≤ maxDays" });

export async function createProduct(actor: Actor, raw: z.input<typeof createProductInput>) {
  const input = parseInput(createProductInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "product.create");
  const { variants, kit, ...fields } = input;
  try {
    return await withTransaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          ...fields,
          variants: { create: variants },
          kitComponents: { create: kit.map((k, i) => ({ ...k, sortOrder: i })) },
        },
        include: { variants: true, kitComponents: true },
      });
      await audit(tx, actor, "product.create", { type: "Product", id: product.id }, { sku: product.sku });
      return product;
    });
  } catch (e) {
    uniqueToConflict(e, "Product SKU/slug or variant size");
  }
}

export const updateProductInput = z.object({
  productId: z.uuid(),
  patch: z.object(productFields).partial().extend({ status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional() }),
});

/**
 * Price changes apply to new bookings only: existing bookings keep their price snapshot.
 * Publishing needs a day price and a deposit: a draft may still have none (D-071).
 */
export async function updateProduct(actor: Actor, raw: z.input<typeof updateProductInput>) {
  const input = parseInput(updateProductInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "product.update");
  try {
    return await withTransaction(async (tx) => {
      let publishedAt: Date | undefined;
      if (input.patch.status === "PUBLISHED") {
        const current = await tx.product.findUnique({ where: { id: input.productId }, select: { dayPrice: true, deposit: true, publishedAt: true } });
        if (!current) throw new DomainError("NOT_FOUND", "Product not found");
        if ((input.patch.dayPrice ?? current.dayPrice) === null || (input.patch.deposit ?? current.deposit) === null) {
          throw new DomainError("VALIDATION", "Set the day price and the deposit before publishing", { reason: "price_required" });
        }
        // The first publication makes it a «новинка» (D-073); taking it off and back keeps the date.
        if (!current.publishedAt) publishedAt = new Date();
      }
      const product = await tx.product.update({ where: { id: input.productId }, data: { ...input.patch, ...(publishedAt ? { publishedAt } : {}) } });
      await audit(tx, actor, "product.update", { type: "Product", id: product.id }, input.patch as Prisma.InputJsonValue);
      return product;
    });
  } catch (e) {
    uniqueToConflict(e, "Product SKU/slug");
  }
}

export async function addVariant(actor: Actor, raw: { productId: string } & z.input<typeof variantInput>) {
  const { productId, ...rest } = raw;
  const input = parseInput(variantInput, rest);
  await authorize(actor, Permission.CATALOG_MANAGE, "product.variant_add");
  try {
    return await getPrisma().productVariant.create({ data: { ...input, productId: parseInput(z.uuid(), productId) } });
  } catch (e) {
    uniqueToConflict(e, "Variant size");
  }
}

/** Suggested accessory for a costume (accessories are products of kind ACCESSORY). */
export async function linkAccessory(actor: Actor, raw: { productId: string; accessoryId: string; isRecommended?: boolean }) {
  const input = parseInput(z.object({ productId: z.uuid(), accessoryId: z.uuid(), isRecommended: z.boolean().default(true) }), raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "product.accessory_link");
  const accessory = await getPrisma().product.findUnique({ where: { id: input.accessoryId } });
  if (!accessory || accessory.kind !== "ACCESSORY") throw new DomainError("VALIDATION", "Not an accessory product");
  return getPrisma().productAccessory.upsert({
    where: { productId_accessoryId: { productId: input.productId, accessoryId: input.accessoryId } },
    create: input,
    update: { isRecommended: input.isRecommended },
  });
}

export const defineAttributeInput = z.object({
  code: z.string().trim().regex(/^[a-z][a-z0-9_]{1,40}$/),
  name: localized,
  valueType: z.enum(["TEXT", "NUMBER", "BOOLEAN", "ENUM"]),
  scope: z.enum(["PRODUCT", "UNIT"]),
  options: z.array(z.object({ value: z.string().min(1), label: localized })).optional(),
  categoryId: z.uuid().optional(),
  isFilterable: z.boolean().default(false),
});

/** Admin-defined characteristic (no hard-coded list of characters or types — SPEC §4). */
export async function defineAttribute(actor: Actor, raw: z.input<typeof defineAttributeInput>) {
  const input = parseInput(defineAttributeInput, raw);
  if (input.valueType === "ENUM" && !input.options?.length) {
    throw new DomainError("VALIDATION", "ENUM attribute needs options");
  }
  await authorize(actor, Permission.CATALOG_MANAGE, "attribute.define");
  try {
    return await getPrisma().attributeDefinition.create({
      data: { ...input, options: input.options as Prisma.InputJsonValue | undefined },
    });
  } catch (e) {
    uniqueToConflict(e, "Attribute code");
  }
}

function validateAttributeValue(def: { valueType: string; options: unknown }, value: unknown): Prisma.InputJsonValue {
  switch (def.valueType) {
    case "TEXT": return parseInput(z.string().min(1).max(500), value);
    case "NUMBER": return parseInput(z.number().finite(), value);
    case "BOOLEAN": return parseInput(z.boolean(), value);
    case "ENUM": {
      const allowed = ((def.options as Array<{ value: string }> | null) ?? []).map((o) => o.value);
      return parseInput(z.string().refine((v) => allowed.includes(v), "Unknown option"), value);
    }
    default: throw new DomainError("VALIDATION", "Unknown attribute type");
  }
}

export async function setAttributeValue(
  actor: Actor,
  raw: { attributeId: string; productId?: string; unitId?: string; value: unknown },
) {
  const permission = raw.unitId ? Permission.INVENTORY_MANAGE : Permission.CATALOG_MANAGE;
  await authorize(actor, permission, "attribute.set");
  const db = getPrisma();
  const def = await db.attributeDefinition.findUnique({ where: { id: parseInput(z.uuid(), raw.attributeId) } });
  if (!def) throw new DomainError("NOT_FOUND", "Attribute not found");
  const value = validateAttributeValue(def, raw.value);
  if (def.scope === "PRODUCT") {
    const productId = parseInput(z.uuid(), raw.productId);
    return db.productAttributeValue.upsert({
      where: { productId_attributeId: { productId, attributeId: def.id } },
      create: { productId, attributeId: def.id, value },
      update: { value },
    });
  }
  const unitId = parseInput(z.uuid(), raw.unitId);
  return db.unitAttributeValue.upsert({
    where: { unitId_attributeId: { unitId, attributeId: def.id } },
    create: { unitId, attributeId: def.id, value },
    update: { value },
  });
}
