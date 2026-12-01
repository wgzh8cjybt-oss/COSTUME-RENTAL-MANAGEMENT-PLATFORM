import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as starter from "@/app/api/admin/catalog/starter/route";
import * as product from "@/app/api/admin/products/[id]/route";
import { setStorageOverride, type ObjectStorage } from "@/server/integrations/storage";
import { createBooking } from "@/server/services/booking";
import { createProduct, updateProduct } from "@/server/services/catalog";
import { createUnit } from "@/server/services/inventory";
import { autoImportStarterCatalog, importStarterCatalog, STARTER_COSTUMES } from "@/server/services/starter-catalog";
import { listProducts } from "@/server/services/storefront";
import { configure, db, expectDomainError, makeCustomer, makeOwner, makeStaff, pickupBooking, resetDb } from "./helpers";

/**
 * The owner's own costumes (D-071, owner 01.12.2026: «когда ты сделаешь каталог, я тебе уже отправлял
 * фотографии»): the chat photos become drafts with photos; prices and units are set by the owner later.
 */

const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
const OWNER_ID = 820000001;

function initData(userId: number) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "T" }) });
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(ADMIN_TOKEN).digest()).update(dcs).digest("hex"));
  return p.toString();
}
const req = (path: string, userId: number, init: RequestInit = {}) =>
  new Request(`http://localhost${path}`, {
    ...init,
    headers: { authorization: `tma ${initData(userId)}`, ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}) },
  });

class MemoryStorage implements ObjectStorage {
  objects = new Map<string, { bytes: Uint8Array; mime: string }>();
  async put(key: string, bytes: Uint8Array, mime: string) {
    this.objects.set(key, { bytes, mime });
  }
}

type Item = { sku: string; name: string; exists: boolean; similar: string | null; thumb: string | null; inflatable: boolean };

const saved = { token: process.env.TELEGRAM_ADMIN_BOT_TOKEN, owner: process.env.OWNER_TELEGRAM_ID };
afterEach(() => {
  process.env.TELEGRAM_ADMIN_BOT_TOKEN = saved.token;
  process.env.OWNER_TELEGRAM_ID = saved.owner;
  if (saved.token === undefined) delete process.env.TELEGRAM_ADMIN_BOT_TOKEN;
  if (saved.owner === undefined) delete process.env.OWNER_TELEGRAM_ID;
  setStorageOverride(undefined);
});

describe("starter catalog from the owner's photos (D-071)", () => {
  let storage: MemoryStorage;
  beforeEach(async () => {
    await resetDb();
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = ADMIN_TOKEN;
    process.env.OWNER_TELEGRAM_ID = String(OWNER_ID);
    storage = new MemoryStorage();
    setStorageOverride(storage);
  });

  it("the owner adds the chosen costumes as drafts with photos; a second tap adds nothing twice", async () => {
    const list = async () => ((await (await starter.GET(req("/x", OWNER_ID))).json()) as { items: Item[]; storage: boolean });
    const before = await list();
    expect(before.storage).toBe(true);
    expect(before.items).toHaveLength(27);
    expect(before.items.every((i) => !i.exists && i.thumb?.startsWith("data:image/jpeg;base64,"))).toBe(true);
    expect(before.items.map((i) => i.sku)).toContain("INF-TREX-01");

    const chosen = ["INF-TREX-01", "ADL-SANTA-01", "ADL-GRINCH-01"];
    const res = await starter.POST(req("/x", OWNER_ID, { method: "POST", body: JSON.stringify({ skus: chosen }) }));
    expect(res.status).toBe(201);
    expect(((await res.json()) as { created: unknown[] }).created).toHaveLength(3);

    const trex = await db().product.findUniqueOrThrow({ where: { sku: "INF-TREX-01" }, include: { variants: true, photos: { include: { originalAsset: true } } } });
    expect(trex).toMatchObject({ status: "DRAFT", dayPrice: null, deposit: null, isInflatable: true, slug: "inf-trex-01", name: { uk: "Надувний динозавр T-Rex" } });
    expect(trex.variants.map((v) => v.sizeLabel)).toEqual(["Один розмір"]);
    expect(trex.photos).toHaveLength(1);
    expect(trex.photos[0]).toMatchObject({ isCover: true, originalAsset: { mimeType: "image/jpeg", kind: "ORIGINAL" } });
    // The photo itself went to storage under the costume's folder.
    const stored = storage.objects.get(trex.photos[0]!.originalAsset.storageKey)!;
    expect(trex.photos[0]!.originalAsset.storageKey.startsWith(`products/${trex.id}/`)).toBe(true);
    expect(stored.bytes.byteLength).toBe(trex.photos[0]!.originalAsset.sizeBytes);
    expect(await db().auditLog.count({ where: { action: "catalog.starter_import" } })).toBe(3);

    const again = await starter.POST(req("/x", OWNER_ID, { method: "POST", body: JSON.stringify({ skus: chosen }) }));
    expect(again.status).toBe(200);
    const repeat = (await again.json()) as { created: unknown[]; skipped: string[] };
    expect(repeat.created).toEqual([]);
    expect([...repeat.skipped].sort()).toEqual([...chosen].sort());
    expect(await db().product.count()).toBe(3);
    expect(storage.objects.size).toBe(5); // the Grinch came with its 3 photos
    const grinch = await db().product.findUniqueOrThrow({ where: { sku: "ADL-GRINCH-01" }, include: { photos: { orderBy: { sortOrder: "asc" } } } });
    expect(grinch.photos.map((p) => p.isCover)).toEqual([true, false, false]);
    const after = await list();
    expect(after.items.filter((i) => i.exists).map((i) => i.sku).sort()).toEqual([...chosen].sort());
  });

  it("a costume the owner made by hand is flagged as similar, not ticked; staff and an empty storage are refused", async () => {
    const owner = await makeOwner();
    await createProduct(owner, { sku: "DINO-01", slug: "dino-01", name: { uk: "Надувний динозавр" }, dayPrice: 80_000, deposit: 200_000, variants: [{ sizeLabel: "M" }] });
    const items = ((await (await starter.GET(req("/x", OWNER_ID))).json()) as { items: Item[] }).items;
    expect(items.find((i) => i.sku === "INF-TREX-01")!.similar).toBe("Надувний динозавр (DINO-01)");
    expect(items.find((i) => i.sku === "ADL-SANTA-01")!.similar).toBeNull();

    await expectDomainError(importStarterCatalog(await makeStaff(), { skus: ["ADL-SANTA-01"] }), "FORBIDDEN");
    await expectDomainError(importStarterCatalog(owner, { skus: ["ADL-SANTA-01"] }, { storage: null }), "NOT_CONFIGURED");
    await expectDomainError(importStarterCatalog(owner, { skus: ["NOT-OURS-01"] }), "VALIDATION");
    expect(await db().product.count()).toBe(1);
  });

  it("a draft without a price cannot be published or booked; with price, deposit and a unit it works as usual", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { created } = await importStarterCatalog(owner, { skus: ["INF-FROG-01"] });
    const productId = created[0]!.productId;
    const patch = (body: unknown) => product.PATCH(req("/x", OWNER_ID, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: productId }) });

    const refused = await patch({ status: "PUBLISHED" });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.details).toMatchObject({ reason: "price_required" });
    await expectDomainError(updateProduct(owner, { productId, patch: { dayPrice: 90_000, status: "PUBLISHED" } }), "VALIDATION"); // deposit still missing
    // The database itself never lets an unpriced costume be published.
    await expect(db().product.update({ where: { id: productId }, data: { status: "PUBLISHED" } })).rejects.toThrow();
    expect(await listProducts({})).toEqual([]);

    // Even a staff booking (drafts allowed for staff) cannot price it.
    const variant = await db().productVariant.findFirstOrThrow({ where: { productId } });
    await createUnit(owner, { productId, variantId: variant.id, inventoryPrefix: "FROG", techStatus: "OK" });
    const customer = await makeCustomer();
    const err = await expectDomainError(
      createBooking(owner, { ...pickupBooking(variant.id), customerId: customer.customerId }, { now: new Date("2026-12-01T08:00:00Z") }),
      "UNAVAILABLE",
    );
    expect(err.details).toMatchObject({ reason: "no_price" });

    expect((await patch({ dayPrice: 90_000, deposit: 250_000 })).status).toBe(200);
    expect((await patch({ status: "PUBLISHED" })).status).toBe(200);
    expect((await listProducts({})).map((p) => p.slug)).toEqual(["inf-frog-01"]);
    const booked = await createBooking(customer, pickupBooking(variant.id), { now: new Date("2026-12-01T08:00:00Z") });
    expect(booked.number).toMatch(/^R-/);
  });

  it("the worker adds the owner's costumes by itself once (owner: «сделай мне это в бот-аппе»); hand-made look-alikes are left to the owner", async () => {
    const owner = await makeOwner();
    // Without photo storage nothing happens and nothing is marked: the next start tries again.
    expect(await autoImportStarterCatalog({ storage: null })).toEqual({ ran: false, reason: "no_storage" });
    expect(await db().auditLog.count({ where: { action: "catalog.starter_auto" } })).toBe(0);

    await createProduct(owner, { sku: "GRINCH-7", slug: "grinch-7", name: { uk: "Грінч" }, dayPrice: 70_000, deposit: 150_000, variants: [{ sizeLabel: "M" }] });
    const first = await autoImportStarterCatalog();
    // Both starter Grinches look like the owner's own «Грінч»: left for the owner to decide.
    expect(first).toMatchObject({
      ran: true, leftForOwner: ["ADL-GRINCH-01", "ADL-GRINCH-02"], photosAdded: 0,
      collections: ["novyi-rik", "vechirka-90-kh", "domashni-tvarynky", "tvarynky"],
    });
    expect(first.ran && first.created).toHaveLength(25);
    expect(await db().product.count({ where: { status: "DRAFT", dayPrice: null } })).toBe(25);
    expect(await db().productPhoto.count()).toBe(29); // some costumes have 2 photos
    expect(storage.objects.size).toBe(29);
    const collections = await db().collection.findMany({ orderBy: { sortOrder: "asc" }, include: { products: { include: { product: { select: { sku: true } } }, orderBy: { sortOrder: "asc" } } } });
    expect(collections.map((c) => [c.emoji, (c.name as { uk: string }).uk, c.products.length])).toEqual([
      ["🎄", "Новий рік", 5], ["🕺", "Стиль 90-х", 10], ["🐱", "Домашні тваринки", 3], ["🐾", "Тваринки", 5],
    ]);
    // Pets and the other animals never share a costume (owner: «отдельно»).
    const [pets, animals] = [collections[2]!, collections[3]!].map((c) => c.products.map((p) => p.product.sku));
    expect(pets!.filter((sku) => animals!.includes(sku))).toEqual([]);
    expect(collections[0]!.products.map((p) => p.product.sku)).toEqual(["ADL-SANTA-01", "ADL-DIDMOROZ-01", "ADL-DIDMOROZ-02", "ADL-SNOWMAIDEN-01", "ADL-ELF-01"]);

    // Once per database: a restart, or a costume the owner later archives or renames, never brings anything back.
    expect(await autoImportStarterCatalog()).toEqual({ ran: false, reason: "done_before" });
    expect(await db().product.count()).toBe(26);
    expect(await db().collection.count()).toBe(4);
    const items = ((await (await starter.GET(req("/x", OWNER_ID))).json()) as { items: Item[] }).items;
    expect(items.filter((i) => !i.exists).map((i) => i.sku)).toEqual(["ADL-GRINCH-01", "ADL-GRINCH-02"]);
    expect(items.find((i) => i.sku === "ADL-GRINCH-01")!.similar).toBe("Грінч (GRINCH-7)");
  });

  it("production after the first batch: batch 2 adds the new costumes, the new photos of the Grinch and the sheikh, and the collections — once", async () => {
    const owner = await makeOwner();
    // As the first version left it: two costumes with their cover only, and the batch-1 marker.
    await importStarterCatalog(owner, { skus: ["ADL-GRINCH-01", "ADL-SHEIKH-01"] });
    const extra = await db().productPhoto.findMany({ where: { isCover: false } });
    await db().productPhoto.deleteMany({ where: { id: { in: extra.map((p) => p.id) } } });
    await db().mediaAsset.deleteMany({ where: { id: { in: extra.map((p) => p.originalAssetId) } } });
    await db().mediaAsset.updateMany({ data: { checksum: null } });
    await db().auditLog.create({ data: { actorType: "SYSTEM", action: "catalog.starter_auto", data: {} } });

    const res = await autoImportStarterCatalog();
    expect(res).toMatchObject({ ran: true, photosAdded: 3, leftForOwner: [], collections: ["novyi-rik", "vechirka-90-kh", "domashni-tvarynky", "tvarynky"] });
    expect(res.ran && res.created.map((c) => c.sku)).toEqual(STARTER_COSTUMES.filter((c) => c.batch === 2).map((c) => c.sku));
    const grinch = await db().product.findUniqueOrThrow({ where: { sku: "ADL-GRINCH-01" }, include: { photos: { orderBy: { sortOrder: "asc" } } } });
    expect(grinch.photos.map((p) => p.isCover)).toEqual([true, false, false]); // the cover stays the cover
    expect(await db().productPhoto.count({ where: { product: { sku: "ADL-SHEIKH-01" } } })).toBe(2);
    // Two starter Grinches are different costumes, not look-alikes of each other.
    expect(await db().product.count({ where: { sku: "ADL-GRINCH-02" } })).toBe(1);
    const photos = await db().productPhoto.count();
    expect(await autoImportStarterCatalog()).toEqual({ ran: false, reason: "done_before" });
    expect(await db().productPhoto.count()).toBe(photos);
  });

  it("production after batch 2: batch 3 adds «Домашні тваринки» and «Тваринки» and renames the 90s collection unless the owner already did", async () => {
    const owner = await makeOwner();
    await importStarterCatalog(owner, { skus: ["INF-CAT-01", "INF-FROG-01", "INF-TREX-01"] });
    for (const action of ["catalog.starter_auto", "catalog.starter_auto:2"]) await db().auditLog.create({ data: { actorType: "SYSTEM", action, data: {} } });
    await db().collection.create({ data: { slug: "vechirka-90-kh", name: { uk: "Вечірка в стилі 90-х" }, emoji: "🕺", sortOrder: 0 } });
    await db().collection.create({ data: { slug: "novyi-rik", name: { uk: "Новорічні" }, emoji: "🎄", sortOrder: 1 } }); // renamed by the owner

    const res = await autoImportStarterCatalog();
    expect(res).toMatchObject({ ran: true, created: [], collections: ["domashni-tvarynky", "tvarynky"] });
    const names = await db().collection.findMany({ orderBy: { sortOrder: "asc" }, include: { products: { include: { product: { select: { sku: true } } } } } });
    expect(names.map((c) => [(c.name as { uk: string }).uk, c.products.map((p) => p.product.sku)])).toEqual([
      ["Стиль 90-х", []], ["Новорічні", []], ["Домашні тваринки", ["INF-CAT-01"]], ["Тваринки", ["INF-FROG-01", "INF-TREX-01"]],
    ]);
    expect(await autoImportStarterCatalog()).toEqual({ ran: false, reason: "done_before" });
  });

  it("the shipped list matches the photos in the app: every costume has its JPEG photo and a thumbnail", async () => {
    expect(STARTER_COSTUMES).toHaveLength(27);
    expect(new Set(STARTER_COSTUMES.map((c) => c.sku)).size).toBe(27);
    // 33 of the owner's 35 photos (two are adverts); no photo is used twice.
    const files = STARTER_COSTUMES.flatMap((c) => c.files);
    expect(files).toHaveLength(33);
    expect(new Set(files).size).toBe(33);
    expect(STARTER_COSTUMES.every((c) => /^[A-Z0-9-]{2,40}$/.test(c.sku))).toBe(true);
    const dir = path.join(process.cwd(), "assets", "starter-catalog");
    for (const c of STARTER_COSTUMES) {
      for (const file of c.files) {
        const photo = await readFile(path.join(dir, file));
        expect([photo[0], photo[1]]).toEqual([0xff, 0xd8]); // JPEG
      }
      const thumb = await readFile(path.join(dir, `thumb-${String(c.n).padStart(2, "0")}.jpg`));
      expect([thumb[0], thumb[1]]).toEqual([0xff, 0xd8]);
    }
  });
});
