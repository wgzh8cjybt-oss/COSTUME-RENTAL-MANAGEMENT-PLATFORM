import { z } from "zod";
import { getPrisma } from "@/server/db/client";
import { withTransaction, type Tx } from "@/server/db/tx";
import { actorId, SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { imageProcessingStatus } from "@/server/integrations/image-processing";
import { audit } from "./audit";
import { parseInput } from "@/server/validation";

/**
 * Catalog photos and their AI-processing lifecycle (addendum A).
 * - Original assets are never modified or deleted; processed versions are separate assets.
 * - Processing is asynchronous: NOT_REQUESTED → PENDING → PROCESSING → DONE | FAILED,
 *   with automatic retries (PENDING again with backoff) until MAX_ATTEMPTS.
 * - Customers see the processed version only after the owner APPROVES it; otherwise the original.
 * - Processing (D-002) runs on our own server: background removal + light/sharpness. New uploads are
 *   queued automatically when it can run here; the worker (src/server/jobs/photo-processor.ts) does it.
 * Upload to S3 happens in the owner Mini App (stage 6B).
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

/** Owner 30.11.2026 (D-002): every photo gets the background removed and light/sharpness improved, one approval. */
export const STANDARD_PROCESSING = ["REMOVE_BACKGROUND", "ENHANCE"] as const;
const STANDARD_OPERATIONS = { operations: [...STANDARD_PROCESSING], background: null };
/** HEIC (iPhone) cannot be decoded on the server; such photos are shown as uploaded. */
const processable = (mimeType: string) => mimeType !== "image/heic";

/**
 * Registers an uploaded original as the last photo of the product; the first one becomes the cover.
 * When background removal can run here, the photo is queued for it at once (the owner then approves).
 */
export async function registerProductPhoto(actor: Actor, raw: z.input<typeof registerPhotoInput>, opts: { now?: Date } = {}) {
  const input = parseInput(registerPhotoInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.register");
  return withTransaction((tx) => registerPhotoInTx(tx, actor, input, opts));
}

/** The same inside a caller's transaction (e.g. a costume and its photo created together, D-071). */
export async function registerPhotoInTx(tx: Tx, actor: Actor, input: z.output<typeof registerPhotoInput>, opts: { now?: Date } = {}) {
  const autoProcess = processable(input.asset.mimeType) && imageProcessingStatus().available;
  await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${input.productId}::uuid FOR UPDATE`;
  const asset = await tx.mediaAsset.create({ data: { ...input.asset, kind: "ORIGINAL", createdById: actorId(actor) } });
  const last = await tx.productPhoto.findFirst({ where: { productId: input.productId }, orderBy: { sortOrder: "desc" } });
  const hasCover = await tx.productPhoto.count({ where: { productId: input.productId, isCover: true } });
  const photo = await tx.productPhoto.create({
    data: {
      productId: input.productId, originalAssetId: asset.id, sortOrder: (last?.sortOrder ?? -1) + 1,
      isCover: hasCover === 0, createdById: actorId(actor),
      ...(autoProcess
        ? { processingStatus: "PENDING" as const, processingOperations: STANDARD_OPERATIONS, nextAttemptAt: opts.now ?? new Date() }
        : {}),
    },
  });
  await audit(tx, actor, "photo.register", { type: "Product", id: input.productId }, { photoId: photo.id, autoProcess });
  return photo;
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
    // The cover is always shown to customers (D-080).
    await tx.productPhoto.update({ where: { id: photoId }, data: { isCover: true, isVisible: true } });
  });
}

export const photoVisibilityInput = z.object({ photoId: z.uuid(), visible: z.boolean() });

/**
 * Shows or hides a photo for customers (D-080, owner 01.12.2026: one photo now, more later); it stays in the
 * panel either way. The cover is always shown: another cover is chosen first.
 */
export async function setPhotoVisibility(actor: Actor, raw: z.input<typeof photoVisibilityInput>) {
  const input = parseInput(photoVisibilityInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.visibility");
  return withTransaction(async (tx) => {
    const photo = await tx.productPhoto.findUnique({ where: { id: input.photoId } });
    if (!photo) throw new DomainError("NOT_FOUND", "Photo not found");
    if (photo.isCover && !input.visible) throw new DomainError("CONFLICT", "The cover is always shown: choose another cover first");
    if (photo.isVisible === input.visible) return { changed: false };
    await tx.productPhoto.update({ where: { id: photo.id }, data: { isVisible: input.visible } });
    await audit(tx, actor, "photo.visibility", { type: "Product", id: photo.productId }, { photoId: photo.id, visible: input.visible });
    return { changed: true };
  });
}

export const requestProcessingInput = z.object({
  photoId: z.uuid(),
  operations: z.array(z.enum(["REMOVE_BACKGROUND", "REPLACE_BACKGROUND", "ENHANCE", "UPSCALE"])).min(1),
  background: z.object({ color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(), preset: z.string().max(40).optional() }).optional(),
});

/**
 * Queues AI processing. A new request discards a previous result (the asset stays stored): customers see
 * the original until the new one is approved. Not while the photo is being processed; not for HEIC.
 */
export async function requestPhotoProcessing(actor: Actor, raw: z.input<typeof requestProcessingInput>, opts: { now?: Date } = {}) {
  const input = parseInput(requestProcessingInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.process_request");
  if (!imageProcessingStatus().available) throw new DomainError("NOT_CONFIGURED", "Photo processing is not available on this server");
  return withTransaction(async (tx) => {
    // Row lock: the worker skips this photo until we are done (FOR UPDATE SKIP LOCKED in the claim).
    await tx.$queryRaw`SELECT id FROM "ProductPhoto" WHERE id = ${input.photoId}::uuid FOR UPDATE`;
    const current = await tx.productPhoto.findUnique({ where: { id: input.photoId }, include: { originalAsset: { select: { mimeType: true } } } });
    if (!current) throw new DomainError("NOT_FOUND", "Photo not found");
    if (current.processingStatus === "PROCESSING") throw new DomainError("CONFLICT", "The photo is being processed right now");
    if (!processable(current.originalAsset.mimeType)) throw new DomainError("VALIDATION", "HEIC photos cannot be processed: upload JPEG, PNG or WebP");
    const photo = await tx.productPhoto.update({
      where: { id: input.photoId },
      data: {
        processingStatus: "PENDING", processingOperations: { operations: input.operations, background: input.background ?? null },
        processingAttempts: 0, processingError: null, nextAttemptAt: opts.now ?? new Date(),
        approvalStatus: "NONE", processedAssetId: null, approvedAt: null, approvedById: null,
      },
    });
    await audit(tx, actor, "photo.process_request", { type: "ProductPhoto", id: photo.id }, { operations: input.operations });
    return photo;
  });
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
export async function completePhotoProcessing(raw: { photoId: string; asset: z.input<typeof assetInput>; provider?: string }) {
  const input = parseInput(z.object({ photoId: z.uuid(), asset: assetInput, provider: z.string().max(200).optional() }), raw);
  return withTransaction(async (tx) => {
    await loadProcessing(tx, input.photoId);
    const asset = await tx.mediaAsset.create({ data: { ...input.asset, kind: "PROCESSED" } });
    const photo = await tx.productPhoto.update({
      where: { id: input.photoId },
      data: { processingStatus: "DONE", processedAssetId: asset.id, processingError: null, nextAttemptAt: null, approvalStatus: "PENDING" },
    });
    await audit(tx, SYSTEM_ACTOR, "photo.processed", { type: "ProductPhoto", id: photo.id }, { assetId: asset.id, provider: input.provider ?? null });
    return photo;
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

/**
 * A photo left in PROCESSING (the worker was restarted, or the system stopped it for lack of memory)
 * goes back to the queue after `staleMinutes`; after MAX_PROCESSING_ATTEMPTS it is FAILED.
 */
export async function recoverStalePhotoProcessing(opts: { now?: Date; staleMinutes?: number } = {}): Promise<number> {
  const now = opts.now ?? new Date();
  const stale = { processingStatus: "PROCESSING" as const, processingStartedAt: { lt: new Date(now.getTime() - (opts.staleMinutes ?? 15) * 60_000) } };
  const failed = await getPrisma().productPhoto.updateMany({
    where: { ...stale, processingAttempts: { gte: MAX_PROCESSING_ATTEMPTS } },
    data: { processingStatus: "FAILED", processingError: "Processing was interrupted too many times", nextAttemptAt: null },
  });
  const requeued = await getPrisma().productPhoto.updateMany({
    where: stale,
    data: { processingStatus: "PENDING", processingError: "Processing was interrupted", nextAttemptAt: now },
  });
  return failed.count + requeued.count;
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

/**
 * The owner decides which version customers see: APPROVED → the processed one, REJECTED → the original.
 * The decision can be changed later (both files are kept).
 */
export async function reviewProcessedPhoto(actor: Actor, raw: { photoId: string; decision: "APPROVED" | "REJECTED" }) {
  const input = parseInput(z.object({ photoId: z.uuid(), decision: z.enum(["APPROVED", "REJECTED"]) }), raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "photo.review");
  return withTransaction(async (tx) => {
    const photo = await tx.productPhoto.findUnique({ where: { id: input.photoId } });
    if (!photo || photo.processingStatus !== "DONE" || !photo.processedAssetId || photo.approvalStatus === "NONE") {
      throw new DomainError("CONFLICT", "No processed version to review");
    }
    if (photo.approvalStatus === input.decision) return photo;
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
