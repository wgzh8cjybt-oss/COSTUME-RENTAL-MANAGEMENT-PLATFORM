import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setImageProcessingOverride, type ImageProcessingService } from "@/server/integrations/image-processing";
import { setStorageOverride, type ObjectStorage, type StoredObject } from "@/server/integrations/storage";
import { processDuePhotos } from "@/server/jobs/photo-processor";
import { getCustomerPhotos, requestPhotoProcessing, reviewProcessedPhoto } from "@/server/services/media";
import { approveStarterPhotos, importStarterCatalog, STARTER_PHOTOS_KEEP_ORIGINAL } from "@/server/services/starter-catalog";
import { SYSTEM_ACTOR } from "@/server/auth/actor";
import { NOW, db, makeOwner, resetDb } from "./helpers";

/**
 * Owner 01.12.2026: «Я одобряю фотографии» (D-077) — the processed starter photos go to the catalog without
 * pressing «Схвалити» on each, except the ones where the processing spoiled the picture.
 */

class MemoryStorage implements ObjectStorage {
  objects = new Map<string, { body: Uint8Array; contentType: string }>();
  async put(key: string, body: Uint8Array, contentType: string) {
    this.objects.set(key, { body, contentType });
  }
  async get(key: string): Promise<StoredObject | null> {
    const o = this.objects.get(key);
    return o ? { body: o.body, contentType: o.contentType, size: o.body.byteLength } : null;
  }
}

class FakeCutout implements ImageProcessingService {
  readonly providerName = "fake-cutout";
  async process() {
    return { bytes: new Uint8Array([7, 7, 7]), mimeType: "image/webp", width: 30, height: 40, provider: this.providerName };
  }
}

afterEach(() => {
  setImageProcessingOverride(undefined);
  setStorageOverride(undefined);
});

async function photosOf(sku: string) {
  return db().productPhoto.findMany({
    where: { product: { sku } },
    orderBy: { sortOrder: "asc" },
    include: { originalAsset: true },
  });
}

async function upload(productId: string, sizeBytes: number, createdById: string | null) {
  const key = `products/x/${sizeBytes}-${createdById ?? "system"}.jpg`;
  const asset = await db().mediaAsset.create({ data: { kind: "ORIGINAL", storageKey: key, mimeType: "image/jpeg", sizeBytes, createdById } });
  await db().productPhoto.create({
    data: { productId, originalAssetId: asset.id, sortOrder: 9, processingStatus: "PENDING", nextAttemptAt: NOW, createdById },
  });
  const { getStorage } = await import("@/server/integrations/storage");
  await getStorage()!.put(key, new Uint8Array(sizeBytes), "image/jpeg");
}

describe("owner's approval of the starter photos (D-077)", () => {
  beforeEach(async () => {
    await resetDb();
    setStorageOverride(new MemoryStorage());
    setImageProcessingOverride(new FakeCutout());
  });

  it("approves each checked photo once it is processed, keeps the spoiled ones as originals, never undoes the owner", async () => {
    const owner = await makeOwner();
    expect(await approveStarterPhotos(NOW)).toEqual({ approved: [], waiting: 0, matched: 0 }); // before the import
    // The sheikh (2nd photo loses the chain), the Grinch (2nd and 3rd spoiled), the mouse.
    await importStarterCatalog(owner, { skus: ["ADL-SHEIKH-01", "ADL-GRINCH-01", "INF-MOUSE-01"] }, { now: NOW });
    expect(STARTER_PHOTOS_KEEP_ORIGINAL.has("adl-sheikh-01-2.jpg")).toBe(true);

    // Still in processing: nothing approved yet, the worker asks again.
    expect(await approveStarterPhotos(NOW)).toEqual({ approved: [], waiting: 3, matched: 3 });
    expect(await processDuePhotos({ now: NOW, limit: 10 })).toMatchObject({ done: 6, failed: 0 });

    const first = await approveStarterPhotos(NOW);
    expect(first.approved.sort()).toEqual(["costume-01.jpg", "costume-10.jpg", "inf-mouse-01-1.jpg"]);
    expect(first.waiting).toBe(0);
    expect(await approveStarterPhotos(NOW)).toEqual({ approved: [], waiting: 0, matched: 3 }); // once

    const sheikh = await photosOf("ADL-SHEIKH-01");
    expect(sheikh.map((p) => p.approvalStatus)).toEqual(["APPROVED", "PENDING"]);
    expect((await photosOf("ADL-GRINCH-01")).map((p) => p.approvalStatus)).toEqual(["APPROVED", "PENDING", "PENDING"]);
    // Customers see the processed cover and the original of the spoiled one.
    expect((await getCustomerPhotos(sheikh[0]!.productId)).map((p) => p.processed)).toEqual([true, false]);
    const marks = await db().auditLog.findMany({ where: { action: "catalog.starter_photo_approve" } });
    expect(marks).toHaveLength(3);
    expect(marks[0]!.actorType).toBe("SYSTEM");

    // The owner rejects one and asks to process another again: the approval is not repeated.
    const [grinchCover] = await photosOf("ADL-GRINCH-01");
    await reviewProcessedPhoto(owner, { photoId: grinchCover!.id, decision: "REJECTED" });
    const [mouse] = await photosOf("INF-MOUSE-01");
    await requestPhotoProcessing(owner, { photoId: mouse!.id, operations: ["REMOVE_BACKGROUND", "ENHANCE"] }, { now: NOW });
    expect(await approveStarterPhotos(NOW)).toEqual({ approved: [], waiting: 1, matched: 3 });
    await processDuePhotos({ now: NOW, limit: 10 });
    expect(await approveStarterPhotos(NOW)).toEqual({ approved: [], waiting: 0, matched: 3 });
    expect((await photosOf("ADL-GRINCH-01"))[0]!.approvalStatus).toBe("REJECTED");
    expect((await photosOf("INF-MOUSE-01"))[0]!.approvalStatus).toBe("PENDING"); // the owner decides now
  });

  it("only the owner's starter files: a photo the owner uploads to a starter costume is left for the panel", async () => {
    const owner = await makeOwner();
    await importStarterCatalog(owner, { skus: ["INF-MOUSE-01"] }, { now: NOW });
    const [mouse] = await photosOf("INF-MOUSE-01");
    const own = await db().mediaAsset.create({
      data: { kind: "ORIGINAL", storageKey: "products/x/own.jpg", mimeType: "image/jpeg", sizeBytes: 3, checksum: "f".repeat(64) },
    });
    await db().productPhoto.create({
      data: { productId: mouse!.productId, originalAssetId: own.id, sortOrder: 5, processingStatus: "PENDING", nextAttemptAt: NOW },
    });
    await (await import("@/server/integrations/storage")).getStorage()!.put("products/x/own.jpg", new Uint8Array([1, 2, 3]), "image/jpeg");
    await processDuePhotos({ now: NOW, limit: 10 });
    expect(await approveStarterPhotos(NOW)).toEqual({ approved: ["inf-mouse-01-1.jpg"], waiting: 0, matched: 1 });
    expect((await photosOf("INF-MOUSE-01")).map((p) => p.approvalStatus)).toEqual(["APPROVED", "PENDING"]);
  });

  it("the first batch came before checksums were stored: found by costume and exact file size, never the owner's uploads", async () => {
    const owner = await makeOwner();
    await importStarterCatalog(SYSTEM_ACTOR, { skus: ["ADL-SHEIKH-01", "ADL-SANTA-01"] }, { now: NOW });
    await db().mediaAsset.updateMany({ data: { checksum: null } }); // as the worker added them in 5814939
    const [santa] = await photosOf("ADL-SANTA-01");
    // The owner's own upload of exactly the same size, and one the server did not add: left for the panel.
    await upload(santa!.productId, santa!.originalAsset.sizeBytes, owner.type === "STAFF" ? owner.staffId : null);
    await processDuePhotos({ now: NOW, limit: 10 });

    const r = await approveStarterPhotos(NOW);
    expect(r.approved.sort()).toEqual(["costume-01.jpg", "costume-11.jpg"]);
    expect(r).toMatchObject({ waiting: 0, matched: 2 });
    expect((await photosOf("ADL-SHEIKH-01")).map((p) => p.approvalStatus)).toEqual(["APPROVED", "PENDING"]); // chain lost: original
    expect((await photosOf("ADL-SANTA-01")).map((p) => p.approvalStatus)).toEqual(["APPROVED", "PENDING"]);
  });
});
