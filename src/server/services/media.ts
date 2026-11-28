import { z } from "zod";
import { getPrisma } from "@/server/db/client";
import { withTransaction, type Tx } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { parseInput } from "@/server/validation";

/**
 * Catalog photos and their AI-processing lifecycle (addendum A).
 * - Original assets are never modified or deleted; processed versions are separate assets.
 * - Processing is asynchronous: NOT_REQUESTED → PENDING → PROCESSING → DONE | FAILED,
 *   with automatic retries (PENDING again with backoff) until MAX_ATTEMPTS.
 * - Customers see the processed version only after the owner APPROVES it; otherwise the original.
 * Upload to S3 happens in the admin bot / owner Mini App (stages 5 / 6B); the worker that calls
 * the provider is stage 7.
 */
export const MAX_PROCESSING_ATTEMPTS = 5;
const BACKOFF_MINUTES = [1, 5, 15, 60];

const assetInput = z.object({
  storageKey: z.string().min(3).max(500),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "image/heic"]),
  sizeBytes: z.int().positive().max(30 * 1024 * 1024),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  checksum: z.string().max(128).optional(),
});

export const registerPhotoInput = z.object({ productId: z.uuid(), asset: assetInput });

/** Registers an uploaded original as the last photo of the product; the first one becomes the cover. */
export async function registerProductPhoto(actor: Actor, raw: z.input<typeof registerPhotoInput>) {
  const input = parseInput(registerPhotoInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.register");
  return withTransaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${input.productId}::uuid FOR UPDATE`;
    const asset = await tx.mediaAsset.create({ data: { ...input.asset, kind: "ORIGINAL", createdById: actorId(actor) } });
    const last = await tx.productPhoto.findFirst({ where: { productId: input.productId }, orderBy: { sortOrder: "desc" } });
    const hasCover = await tx.productPhoto.count({ where: { productId: input.productId, isCover: true } });
    const photo = await tx.productPhoto.create({
      data: {
        productId: input.productId, originalAssetId: asset.id, sortOrder: (last?.sortOrder ?? -1) + 1,
        isCover: hasCover === 0, createdById: actorId(actor),
      },
    });
    await audit(tx, actor, "photo.register", { type: "Product", id: input.productId }, { photoId: photo.id });
    return photo;
  });
}

/** Manual order of photos: `photoIds` in the desired order (must list all photos of the product). */
export async function reorderPhotos(actor: Actor, raw: { productId: string; photoIds: string[] }) {
  const input = parseInput(z.object({ productId: z.uuid(), photoIds: z.array(z.uuid()).min(1) }), raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.reorder");
  return withTransaction(async (tx) => {
    const photos = await tx.productPhoto.findMany({ where: { productId: input.productId }, select: { id: true } });
    const known = new Set(photos.map((p) => p.id));
    if (photos.length !== input.photoIds.length || input.photoIds.some((id) => !known.has(id))) {
      throw new DomainError("VALIDATION", "photoIds must list every photo of the product exactly once");
    }
    for (const [i, id] of input.photoIds.entries()) {
      await tx.productPhoto.update({ where: { id }, data: { sortOrder: i } });
    }
  });
}

export async function setCoverPhoto(actor: Actor, raw: { photoId: string }) {
  const { photoId } = parseInput(z.object({ photoId: z.uuid() }), raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.cover");
  return withTransaction(async (tx) => {
    const photo = await tx.productPhoto.findUnique({ where: { id: photoId } });
    if (!photo) throw new DomainError("NOT_FOUND", "Photo not found");
    await tx.productPhoto.updateMany({ where: { productId: photo.productId, isCover: true }, data: { isCover: false } });
    await tx.productPhoto.update({ where: { id: photoId }, data: { isCover: true } });
  });
}

export const requestProcessingInput = z.object({
  photoId: z.uuid(),
  operations: z.array(z.enum(["REMOVE_BACKGROUND", "REPLACE_BACKGROUND", "ENHANCE", "UPSCALE"])).min(1),
  background: z.object({ color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(), preset: z.string().max(40).optional() }).optional(),
});

/** Queues AI processing. A new request discards a previous unapproved result (the asset stays stored). */
export async function requestPhotoProcessing(actor: Actor, raw: z.input<typeof requestProcessingInput>, opts: { now?: Date } = {}) {
  const input = parseInput(requestProcessingInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.process_request");
  const photo = await getPrisma().productPhoto.update({
    where: { id: input.photoId },
    data: {
      processingStatus: "PENDING", processingOperations: { operations: input.operations, background: input.background ?? null },
      processingAttempts: 0, processingError: null, nextAttemptAt: opts.now ?? new Date(),
      approvalStatus: "NONE", processedAssetId: null, approvedAt: null, approvedById: null,
    },
  });
  return photo;
}

/** Worker side: claims due PENDING photos (SKIP LOCKED, safe for several workers). */
export async function claimPhotosForProcessing(limit: number, opts: { now?: Date } = {}) {
  const now = opts.now ?? new Date();
  return withTransaction(async (tx) =>
    tx.$queryRaw<Array<{ id: string; originalAssetId: string; processingOperations: unknown; processingAttempts: number }>>`
      UPDATE "ProductPhoto" p SET "processingStatus" = 'PROCESSING', "processingStartedAt" = ${now},
             "processingAttempts" = p."processingAttempts" + 1, "updatedAt" = ${now}
      WHERE p.id IN (
        SELECT id FROM "ProductPhoto"
        WHERE "processingStatus" = 'PENDING' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now})
        ORDER BY "nextAttemptAt" NULLS FIRST
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING p.id::text AS id, p."originalAssetId"::text AS "originalAssetId", p."processingOperations", p."processingAttempts"`,
  );
}

async function loadProcessing(tx: Tx, photoId: string) {
  const photo = await tx.productPhoto.findUnique({ where: { id: photoId } });
  if (!photo) throw new DomainError("NOT_FOUND", "Photo not found");
  if (photo.processingStatus !== "PROCESSING") throw new DomainError("CONFLICT", "Photo is not being processed");
  return photo;
}

/** Stores the processed version as a NEW asset and waits for owner approval. */
export async function completePhotoProcessing(raw: { photoId: string; asset: z.input<typeof assetInput> }) {
  const input = parseInput(z.object({ photoId: z.uuid(), asset: assetInput }), raw);
  return withTransaction(async (tx) => {
    await loadProcessing(tx, input.photoId);
    const asset = await tx.mediaAsset.create({ data: { ...input.asset, kind: "PROCESSED" } });
    return tx.productPhoto.update({
      where: { id: input.photoId },
      data: { processingStatus: "DONE", processedAssetId: asset.id, processingError: null, nextAttemptAt: null, approvalStatus: "PENDING" },
    });
  });
}

/** Records a failure: retried with backoff while attempts remain, then FAILED. */
export async function failPhotoProcessing(raw: { photoId: string; error: string; retryable: boolean }, opts: { now?: Date } = {}) {
  const input = parseInput(z.object({ photoId: z.uuid(), error: z.string().max(2000), retryable: z.boolean() }), raw);
  const now = opts.now ?? new Date();
  return withTransaction(async (tx) => {
    const photo = await loadProcessing(tx, input.photoId);
    const canRetry = input.retryable && photo.processingAttempts < MAX_PROCESSING_ATTEMPTS;
    const delay = BACKOFF_MINUTES[Math.min(photo.processingAttempts - 1, BACKOFF_MINUTES.length - 1)] ?? 60;
    return tx.productPhoto.update({
      where: { id: input.photoId },
      data: {
        processingStatus: canRetry ? "PENDING" : "FAILED",
        processingError: input.error,
        nextAttemptAt: canRetry ? new Date(now.getTime() + delay * 60_000) : null,
      },
    });
  });
}

/** Owner retries a FAILED photo manually. */
export async function retryPhotoProcessing(actor: Actor, raw: { photoId: string }, opts: { now?: Date } = {}) {
  const { photoId } = parseInput(z.object({ photoId: z.uuid() }), raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.process_retry");
  const res = await getPrisma().productPhoto.updateMany({
    where: { id: photoId, processingStatus: "FAILED" },
    data: { processingStatus: "PENDING", processingAttempts: 0, processingError: null, nextAttemptAt: opts.now ?? new Date() },
  });
  if (res.count === 0) throw new DomainError("CONFLICT", "Only failed processing can be retried");
}

export async function reviewProcessedPhoto(actor: Actor, raw: { photoId: string; decision: "APPROVED" | "REJECTED" }) {
  const input = parseInput(z.object({ photoId: z.uuid(), decision: z.enum(["APPROVED", "REJECTED"]) }), raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.review");
  return withTransaction(async (tx) => {
    const photo = await tx.productPhoto.findUnique({ where: { id: input.photoId } });
    if (!photo || photo.processingStatus !== "DONE" || photo.approvalStatus !== "PENDING") {
      throw new DomainError("CONFLICT", "No processed version awaiting review");
    }
    const updated = await tx.productPhoto.update({
      where: { id: input.photoId },
      data: {
        approvalStatus: input.decision,
        approvedAt: input.decision === "APPROVED" ? new Date() : null,
        approvedById: input.decision === "APPROVED" ? actorId(actor) : null,
      },
    });
    await audit(tx, actor, "photo.review", { type: "ProductPhoto", id: photo.id }, { decision: input.decision });
    return updated;
  });
}

/** Photos for customers: cover first, then manual order; approved processed version or the original. */
export async function getCustomerPhotos(productId: string) {
  const photos = await getPrisma().productPhoto.findMany({
    where: { productId, isVisible: true },
    include: { originalAsset: true, processedAsset: true },
    orderBy: [{ isCover: "desc" }, { sortOrder: "asc" }],
  });
  return photos.map((p) => {
    const useProcessed = p.approvalStatus === "APPROVED" && p.processedAsset !== null;
    const asset = useProcessed ? p.processedAsset! : p.originalAsset;
    return { photoId: p.id, isCover: p.isCover, storageKey: asset.storageKey, mimeType: asset.mimeType, processed: useProcessed };
  });
}
