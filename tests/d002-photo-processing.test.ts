import { createHmac, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as photosRoute from "@/app/api/admin/products/[id]/photos/route";
import {
  ImageProcessingError, imageProcessingStatus, setImageProcessingOverride, type ImageProcessingRequest, type ImageProcessingService,
} from "@/server/integrations/image-processing";
import { toMask, toModelInput } from "@/server/integrations/image-processing/birefnet";
import { LocalBackgroundRemoval } from "@/server/integrations/image-processing/local";
import { MIN_MEMORY_BYTES, memoryLimitBytes } from "@/server/integrations/image-processing/status";
import { setStorageOverride, type ObjectStorage, type StoredObject } from "@/server/integrations/storage";
import { processDuePhotos } from "@/server/jobs/photo-processor";
import { createProduct } from "@/server/services/catalog";
import { getProductForAdmin } from "@/server/services/catalog-admin";
import {
  claimPhotosForProcessing, getCustomerPhotos, MAX_PROCESSING_ATTEMPTS, recoverStalePhotoProcessing, registerProductPhoto,
  requestPhotoProcessing, reviewProcessedPhoto,
} from "@/server/services/media";
import { NOW, db, expectDomainError, hoursAfter, makeOwner, resetDb } from "./helpers";

/** Background removal for catalog photos (D-002): BiRefNet-general-lite on our own server. */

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
  calls: ImageProcessingRequest[] = [];
  failWith: ImageProcessingError | null = null;
  async process(request: ImageProcessingRequest) {
    this.calls.push(request);
    if (this.failWith) throw this.failWith;
    return { bytes: new Uint8Array([7, 7, 7]), mimeType: "image/webp", width: 30, height: 40, provider: this.providerName };
  }
}

const N = 1024 * 1024;
const OFF = process.env.BG_REMOVAL_MODEL_PATH!;

afterEach(() => {
  setImageProcessingOverride(undefined);
  setStorageOverride(undefined);
  process.env.BG_REMOVAL_MODEL_PATH = OFF;
});

describe("BiRefNet pre/post-processing = rembg (D-002)", () => {
  it("input: divided by the image maximum, ImageNet mean/std, channels first", () => {
    const rgb = new Uint8Array(N * 3).fill(51);
    rgb.set([255, 0, 153], 0);
    const x = toModelInput(rgb);
    expect(x).toHaveLength(3 * N);
    expect(x[0]).toBeCloseTo((1 - 0.485) / 0.229, 5); // R of pixel 0
    expect(x[N]).toBeCloseTo((0 - 0.456) / 0.224, 5); // G of pixel 0
    expect(x[2 * N]).toBeCloseTo((0.6 - 0.406) / 0.225, 5); // B of pixel 0
    expect(x[1]).toBeCloseTo((0.2 - 0.485) / 0.229, 5); // R of pixel 1
    // A dark photo is stretched to its own maximum (as rembg does).
    const dark = toModelInput(new Uint8Array(N * 3).fill(100));
    expect(dark[5]).toBeCloseTo((1 - 0.485) / 0.229, 5);
    expect(() => toModelInput(new Uint8Array(10))).toThrow();
  });

  it("output: sigmoid, min-max to 0..255 (floored); a flat prediction is all background", () => {
    expect([...toMask(new Float32Array([10, -10, 0, 0]), 4)]).toEqual([255, 0, 127, 127]);
    // Many pixels at the minimum (flat background) stay transparent: no wrap-around to 255.
    expect([...toMask(new Float32Array([-9.3, -9.3, -9.3, 4.1]), 4)]).toEqual([0, 0, 0, 255]);
    expect([...toMask(new Float32Array([0, 0, 0, 0]), 4)]).toEqual([0, 0, 0, 0]);
  });
});

describe("photo processing lifecycle (D-002)", () => {
  let storage: MemoryStorage;
  let fake: FakeCutout;

  const savedBase = process.env.APP_BASE_URL;
  beforeEach(async () => {
    await resetDb();
    storage = new MemoryStorage();
    fake = new FakeCutout();
    setStorageOverride(storage);
    process.env.APP_BASE_URL = "https://panel.example.com"; // photo links are served by the app (/api/media)
  });
  afterEach(() => {
    if (savedBase === undefined) delete process.env.APP_BASE_URL;
    else process.env.APP_BASE_URL = savedBase;
  });

  async function costume() {
    const owner = await makeOwner();
    const product = await createProduct(owner, {
      sku: "BG-1", slug: "bg-1", name: { uk: "Фон" }, dayPrice: 50_000, deposit: 100_000, variants: [{ sizeLabel: "ONE" }],
    });
    return { owner, product };
  }

  async function upload(owner: Awaited<ReturnType<typeof makeOwner>>, productId: string, mimeType: "image/jpeg" | "image/heic" = "image/jpeg") {
    const key = `products/${productId}/${randomUUID()}.${mimeType === "image/jpeg" ? "jpg" : "heic"}`;
    await storage.put(key, new Uint8Array([1, 2, 3, 4]), mimeType);
    return registerProductPhoto(owner, { productId, asset: { storageKey: key, mimeType, sizeBytes: 4 } }, { now: NOW });
  }

  it("without the model (or memory) it honestly says «not set up»: uploads stay as they are, nothing is queued", async () => {
    expect(imageProcessingStatus()).toEqual({ available: false, provider: null, reason: "no-model", memoryGb: null });
    process.env.BG_REMOVAL_ENABLED = "0"; // the owner's switch wins over everything
    expect(imageProcessingStatus()).toMatchObject({ available: false, reason: "disabled" });
    delete process.env.BG_REMOVAL_ENABLED;
    expect(MIN_MEMORY_BYTES).toBe(7 * 1024 ** 3);
    expect(memoryLimitBytes()).toBeGreaterThan(0);
    const { owner, product } = await costume();
    const photo = await upload(owner, product.id);
    expect(photo.processingStatus).toBe("NOT_REQUESTED");
    await expectDomainError(requestPhotoProcessing(owner, { photoId: photo.id, operations: ["REMOVE_BACKGROUND"] }), "NOT_CONFIGURED");
    expect(await processDuePhotos({ now: NOW })).toEqual({ done: 0, failed: 0, recovered: 0 });
    expect((await getProductForAdmin(owner, product.id)).photoProcessing).toMatchObject({ available: false, reason: "no-model" });
  });

  it("upload → queued at once → cutout stored next to the original → customers see it only after «Схвалити»; the choice can be changed", async () => {
    setImageProcessingOverride(fake);
    const { owner, product } = await costume();
    const photo = await upload(owner, product.id);
    expect(photo).toMatchObject({ processingStatus: "PENDING", processingOperations: { operations: ["REMOVE_BACKGROUND"] } });
    const heic = await upload(owner, product.id, "image/heic");
    expect(heic.processingStatus).toBe("NOT_REQUESTED"); // iPhone HEIC cannot be decoded on the server
    await expectDomainError(requestPhotoProcessing(owner, { photoId: heic.id, operations: ["REMOVE_BACKGROUND"] }), "VALIDATION");

    expect(await processDuePhotos({ now: NOW })).toEqual({ done: 1, failed: 0, recovered: 0 });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ operations: ["REMOVE_BACKGROUND"], image: { mimeType: "image/jpeg" } });
    expect([...fake.calls[0]!.image.bytes]).toEqual([1, 2, 3, 4]);

    const row = await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id }, include: { originalAsset: true, processedAsset: true } });
    expect(row).toMatchObject({ processingStatus: "DONE", approvalStatus: "PENDING", processingError: null });
    expect(row.processedAsset).toMatchObject({ kind: "PROCESSED", mimeType: "image/webp", sizeBytes: 3, width: 30, height: 40 });
    expect(row.processedAsset!.storageKey).toMatch(new RegExp(`^products/${product.id}/[0-9a-f-]{36}\\.webp$`));
    expect(storage.objects.get(row.processedAsset!.storageKey)).toEqual({ body: new Uint8Array([7, 7, 7]), contentType: "image/webp" });
    expect(row.originalAsset.kind).toBe("ORIGINAL"); // the original is kept as it was
    expect(await db().auditLog.findFirst({ where: { action: "photo.processed" } })).toMatchObject({ data: { provider: "fake-cutout" } });

    const shown = async () => (await getCustomerPhotos(product.id)).find((p) => p.photoId === photo.id)!;
    expect(await shown()).toMatchObject({ storageKey: row.originalAsset.storageKey, processed: false });
    await reviewProcessedPhoto(owner, { photoId: photo.id, decision: "APPROVED" });
    expect(await shown()).toMatchObject({ storageKey: row.processedAsset!.storageKey, processed: true });
    await reviewProcessedPhoto(owner, { photoId: photo.id, decision: "REJECTED" });
    expect(await shown()).toMatchObject({ storageKey: row.originalAsset.storageKey, processed: false });
    await reviewProcessedPhoto(owner, { photoId: photo.id, decision: "APPROVED" });
    await reviewProcessedPhoto(owner, { photoId: photo.id, decision: "APPROVED" }); // same choice again: no-op
    expect(await shown()).toMatchObject({ processed: true });
    expect(await db().auditLog.count({ where: { action: "photo.review" } })).toBe(3);

    const admin = await getProductForAdmin(owner, product.id);
    expect(admin.photoProcessing).toMatchObject({ available: true, provider: "fake-cutout" });
    expect(admin.photos.find((p) => p.id === photo.id)).toMatchObject({ processingStatus: "DONE", approvalStatus: "APPROVED", heic: false });
    expect(admin.photos.find((p) => p.id === photo.id)!.processedUrl).toContain(row.processedAsset!.storageKey);
  });

  it("failures: «out of memory» is retried later, an unreadable file fails at once, a missing original fails; asking again starts over", async () => {
    setImageProcessingOverride(fake);
    const { owner, product } = await costume();
    const photo = await upload(owner, product.id);

    fake.failWith = new ImageProcessingError("Not enough memory on the server: the processing was stopped by the system", true);
    expect(await processDuePhotos({ now: NOW })).toMatchObject({ done: 0, failed: 1 });
    let row = await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id } });
    expect(row.processingStatus).toBe("PENDING");
    expect(row.processingError).toContain("memory");
    expect(row.nextAttemptAt!.getTime()).toBeGreaterThan(NOW.getTime());
    expect(await processDuePhotos({ now: NOW })).toMatchObject({ failed: 0 }); // waits (backoff)

    fake.failWith = new ImageProcessingError("Cannot read the image: unsupported", false);
    expect(await processDuePhotos({ now: hoursAfter(NOW, 1) })).toMatchObject({ failed: 1 });
    row = await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id } });
    expect(row.processingStatus).toBe("FAILED");

    fake.failWith = null;
    await requestPhotoProcessing(owner, { photoId: photo.id, operations: ["REMOVE_BACKGROUND"] }, { now: NOW });
    row = await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id } });
    expect(row).toMatchObject({ processingStatus: "PENDING", processingAttempts: 0, processingError: null });

    const asset = await db().mediaAsset.findUniqueOrThrow({ where: { id: row.originalAssetId } });
    storage.objects.delete(asset.storageKey);
    expect(await processDuePhotos({ now: NOW })).toMatchObject({ failed: 1 });
    row = await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id } });
    expect(row).toMatchObject({ processingStatus: "FAILED" });
    expect(row.processingError).toContain("missing");
    expect(fake.calls).toHaveLength(2); // the missing file never reached the processor
  });

  it("a photo left «in processing» (restart, out of memory) returns to the queue; it is not re-requested meanwhile", async () => {
    setImageProcessingOverride(fake);
    const { owner, product } = await costume();
    const photo = await upload(owner, product.id);
    expect(await claimPhotosForProcessing(1, { now: NOW })).toHaveLength(1);
    await expectDomainError(requestPhotoProcessing(owner, { photoId: photo.id, operations: ["REMOVE_BACKGROUND"] }), "CONFLICT");

    expect(await recoverStalePhotoProcessing({ now: new Date(NOW.getTime() + 10 * 60_000) })).toBe(0);
    expect(await recoverStalePhotoProcessing({ now: new Date(NOW.getTime() + 16 * 60_000) })).toBe(1);
    let row = await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id } });
    expect(row).toMatchObject({ processingStatus: "PENDING", processingError: "Processing was interrupted" });

    await db().productPhoto.update({
      where: { id: photo.id },
      data: { processingStatus: "PROCESSING", processingAttempts: MAX_PROCESSING_ATTEMPTS, processingStartedAt: NOW },
    });
    expect(await recoverStalePhotoProcessing({ now: hoursAfter(NOW, 1) })).toBe(1);
    row = await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id } });
    expect(row.processingStatus).toBe("FAILED");
  });
});

describe("panel: «Прибрати фон» and «Схвалити» (D-002)", () => {
  const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
  const OWNER_ID = 820000001;
  const saved = { token: process.env.TELEGRAM_ADMIN_BOT_TOKEN, owner: process.env.OWNER_TELEGRAM_ID };
  const initData = (userId: number) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "T" }) });
    const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
    p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(ADMIN_TOKEN).digest()).update(dcs).digest("hex"));
    return p.toString();
  };
  const post = (productId: string, body: unknown) =>
    photosRoute.POST(
      new Request("http://localhost/x", {
        method: "POST", body: JSON.stringify(body), headers: { authorization: `tma ${initData(OWNER_ID)}`, "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: productId }) },
    );

  beforeEach(async () => {
    await resetDb();
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = ADMIN_TOKEN;
    process.env.OWNER_TELEGRAM_ID = String(OWNER_ID);
  });
  afterEach(() => {
    for (const [k, v] of [["TELEGRAM_ADMIN_BOT_TOKEN", saved.token], ["OWNER_TELEGRAM_ID", saved.owner]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("queues an old photo, then switches which version customers see", async () => {
    const owner = await makeOwner();
    const product = await createProduct(owner, {
      sku: "BG-2", slug: "bg-2", name: { uk: "Фон" }, dayPrice: 50_000, deposit: 100_000, variants: [{ sizeLabel: "ONE" }],
    });
    const storage = new MemoryStorage();
    setStorageOverride(storage);
    const key = `products/${product.id}/${randomUUID()}.jpg`;
    await storage.put(key, new Uint8Array([9]), "image/jpeg");
    const photo = await registerProductPhoto(owner, { productId: product.id, asset: { storageKey: key, mimeType: "image/jpeg", sizeBytes: 1 } });
    expect(photo.processingStatus).toBe("NOT_REQUESTED"); // uploaded before processing was available

    expect((await post(product.id, { action: "removeBackground", photoId: photo.id })).status).toBe(503); // not set up: honest error
    setImageProcessingOverride(new FakeCutout());
    expect((await post(product.id, { action: "removeBackground", photoId: photo.id })).status).toBe(200);
    expect((await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id } })).processingStatus).toBe("PENDING");
    expect((await post(product.id, { action: "review", photoId: photo.id, decision: "APPROVED" })).status).toBe(409); // nothing to review yet
    await processDuePhotos();
    expect((await post(product.id, { action: "review", photoId: photo.id, decision: "APPROVED" })).status).toBe(200);
    expect((await getCustomerPhotos(product.id))[0]!.processed).toBe(true);
    expect((await post(product.id, { action: "review", photoId: photo.id, decision: "MAYBE" })).status).toBe(400);
  });
});

describe("the real model in a separate process (D-002)", () => {
  it("refuses operations it cannot do and unreadable files without loading the model", async () => {
    const local = new LocalBackgroundRemoval();
    await expect(local.process({ image: { bytes: new Uint8Array([1]), mimeType: "image/jpeg" }, operations: ["ENHANCE"] })).rejects.toMatchObject({
      retryable: false,
    });
    const broken = local.process({ image: { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/jpeg" }, operations: ["REMOVE_BACKGROUND"] });
    await expect(broken).rejects.toBeInstanceOf(ImageProcessingError);
    await expect(broken).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("Cannot read the image") });
  });

  const realModel = process.env.BG_REMOVAL_REAL_MODEL_PATH || path.join(process.cwd(), "models", "birefnet-general-lite.onnx");
  const canRun = existsSync(realModel) && memoryLimitBytes() >= MIN_MEMORY_BYTES;

  it.runIf(canRun)("full chain: upload → queued → worker → model process → cutout stored; transparent around, costume untouched", async () => {
    await resetDb();
    process.env.BG_REMOVAL_MODEL_PATH = realModel; // real status check; the child process reads it too
    const storage = new MemoryStorage();
    setStorageOverride(storage);
    const owner = await makeOwner();
    const product = await createProduct(owner, {
      sku: "BG-3", slug: "bg-3", name: { uk: "Фон" }, dayPrice: 50_000, deposit: 100_000, variants: [{ sizeLabel: "ONE" }],
    });
    const [w, h] = [600, 800];
    const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="#d8d8d8"/>
      <circle cx="300" cy="150" r="70" fill="#f0c090"/>
      <rect x="190" y="230" width="220" height="330" rx="40" fill="#b01030"/>
      <rect x="205" y="550" width="80" height="210" fill="#203070"/><rect x="315" y="550" width="80" height="210" fill="#203070"/>
    </svg>`;
    const jpeg = new Uint8Array(await sharp(Buffer.from(svg)).jpeg({ quality: 95 }).toBuffer());
    const key = `products/${product.id}/${randomUUID()}.jpg`;
    await storage.put(key, jpeg, "image/jpeg");
    const photo = await registerProductPhoto(owner, { productId: product.id, asset: { storageKey: key, mimeType: "image/jpeg", sizeBytes: jpeg.byteLength } });
    expect(photo.processingStatus).toBe("PENDING");

    expect(await processDuePhotos()).toEqual({ done: 1, failed: 0, recovered: 0 });
    const row = await db().productPhoto.findUniqueOrThrow({ where: { id: photo.id }, include: { processedAsset: true } });
    expect(row).toMatchObject({ processingStatus: "DONE", approvalStatus: "PENDING" });
    expect(row.processedAsset).toMatchObject({ mimeType: "image/webp", width: w, height: h });
    expect(await db().auditLog.findFirst({ where: { action: "photo.processed" } })).toMatchObject({ data: { provider: expect.stringContaining("BiRefNet") } });

    const { data, info } = await sharp(storage.objects.get(row.processedAsset!.storageKey)!.body).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: w, height: h, channels: 4 });
    const px = (x: number, y: number) => [...data.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)];
    expect(px(15, 15)[3]).toBeLessThan(40); // background corners: transparent
    expect(px(585, 785)[3]).toBeLessThan(40);
    const body = px(300, 400); // the red costume: opaque and still red
    expect(body[3]).toBeGreaterThan(215);
    expect(body[0]).toBeGreaterThan(140);
    expect(body[1]).toBeLessThan(60);
  }, 240_000);
});
