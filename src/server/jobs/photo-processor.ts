import { randomUUID } from "node:crypto";
import { getPrisma } from "@/server/db/client";
import { ImageProcessingError, type ImageOperation } from "@/server/integrations/image-processing";
import { getImageProcessingService } from "@/server/integrations/image-processing/local";
import { getStorage, type StoredObject } from "@/server/integrations/storage";
import { claimPhotosForProcessing, completePhotoProcessing, failPhotoProcessing, recoverStalePhotoProcessing } from "@/server/services/media";

/**
 * Worker step for catalog photos (D-002): takes queued photos one by one, removes the background and
 * stores the result as a separate file next to the original (the original is never touched). The owner
 * then approves it in the panel; until then customers see the original. Does nothing when processing
 * cannot run on this server (no model file / too little memory) or the photo storage is not set up.
 */
const EXT: Record<string, string> = { "image/webp": "webp", "image/png": "png", "image/jpeg": "jpg" };

async function readAll(body: StoredObject["body"]): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

export type PhotoRunResult = { done: number; failed: number; recovered: number };

export async function processDuePhotos(opts: { limit?: number; now?: Date } = {}): Promise<PhotoRunResult> {
  const result: PhotoRunResult = { done: 0, failed: 0, recovered: 0 };
  const service = getImageProcessingService();
  const storage = getStorage();
  if (!service || !storage?.get) return result;
  result.recovered = await recoverStalePhotoProcessing({ now: opts.now });
  const claimed = await claimPhotosForProcessing(opts.limit ?? 3, { now: opts.now });
  for (const job of claimed) {
    const photo = await getPrisma().productPhoto.findUniqueOrThrow({ where: { id: job.id }, include: { originalAsset: true } });
    try {
      const original = await storage.get(photo.originalAsset.storageKey);
      if (!original) throw new ImageProcessingError("The original file is missing in the storage", false);
      const operations = (job.processingOperations as { operations?: ImageOperation[] } | null)?.operations ?? ["REMOVE_BACKGROUND"];
      const out = await service.process({ image: { bytes: await readAll(original.body), mimeType: photo.originalAsset.mimeType }, operations });
      const ext = EXT[out.mimeType];
      if (!ext) throw new ImageProcessingError(`Unexpected result type ${out.mimeType}`, false);
      // Same key shape as uploads (random name), so /api/media serves it the same way.
      const key = `products/${photo.productId}/${randomUUID()}.${ext}`;
      await storage.put(key, out.bytes, out.mimeType);
      await completePhotoProcessing({
        photoId: photo.id, provider: out.provider,
        asset: { storageKey: key, mimeType: out.mimeType as "image/webp", sizeBytes: out.bytes.byteLength, width: out.width, height: out.height },
      });
      result.done++;
    } catch (error) {
      result.failed++;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
      const retryable = error instanceof ImageProcessingError ? error.retryable : true;
      // The owner may have asked again meanwhile (then the photo is no longer PROCESSING): nothing to record.
      await failPhotoProcessing({ photoId: photo.id, error: message, retryable }, { now: opts.now }).catch(() => undefined);
      console.error(JSON.stringify({ worker: "photos", photoId: photo.id, error: message, retryable }));
    }
  }
  return result;
}
