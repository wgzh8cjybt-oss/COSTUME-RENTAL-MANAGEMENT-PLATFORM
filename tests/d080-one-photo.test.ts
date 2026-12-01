import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SYSTEM_ACTOR } from "@/server/auth/actor";
import { setStorageOverride, type ObjectStorage } from "@/server/integrations/storage";
import { getCustomerPhotos, setCoverPhoto, setPhotoVisibility } from "@/server/services/media";
import { hideStarterExtraPhotos, importStarterCatalog } from "@/server/services/starter-catalog";
import { db, expectDomainError, makeCustomer, makeOwner, NOW, resetDb } from "./helpers";

/**
 * Owner 01.12.2026 (D-080): «людям не нужно листать… фото дополнительные мы потом будем добавлять, пока пиши
 * „Немає додаткових фото“» — one photo per costume now; extra photos stay in the panel and can be shown again.
 */

class MemoryStorage implements ObjectStorage {
  async put() {}
}

afterEach(() => setStorageOverride(undefined));

const photosOf = (sku: string) =>
  db().productPhoto.findMany({ where: { product: { sku } }, orderBy: [{ isCover: "desc" }, { sortOrder: "asc" }] });

describe("one photo per costume (D-080)", () => {
  beforeEach(async () => {
    await resetDb();
    setStorageOverride(new MemoryStorage());
  });

  it("hides the extra starter photos once; the owner can show one again and it stays shown", async () => {
    const owner = await makeOwner();
    expect(await hideStarterExtraPhotos()).toEqual({ hidden: 0 }); // nothing imported yet: not marked done
    await importStarterCatalog(SYSTEM_ACTOR, { skus: ["ADL-SHEIKH-01", "ADL-SANTA-01"] }, { now: NOW });
    // A photo the owner adds later is not the server's: never hidden by this step.
    const santa = await db().product.findUniqueOrThrow({ where: { sku: "ADL-SANTA-01" }, select: { id: true } });
    const ownerId = owner.type === "STAFF" ? owner.staffId : null;
    const asset = await db().mediaAsset.create({ data: { kind: "ORIGINAL", storageKey: "products/x/owner.jpg", mimeType: "image/jpeg", sizeBytes: 10, createdById: ownerId } });
    await db().productPhoto.create({ data: { productId: santa.id, originalAssetId: asset.id, sortOrder: 5, createdById: ownerId } });

    expect(await hideStarterExtraPhotos()).toEqual({ hidden: 1 });
    const sheikh = await photosOf("ADL-SHEIKH-01");
    expect(sheikh.map((p) => [p.isCover, p.isVisible])).toEqual([[true, true], [false, false]]);
    expect(await getCustomerPhotos(sheikh[0]!.productId)).toHaveLength(1);
    expect((await photosOf("ADL-SANTA-01")).every((p) => p.isVisible)).toBe(true);

    await setPhotoVisibility(owner, { photoId: sheikh[1]!.id, visible: true });
    expect(await hideStarterExtraPhotos()).toEqual({ hidden: 0 }); // once: the owner's choice stays
    expect(await getCustomerPhotos(sheikh[0]!.productId)).toHaveLength(2);
    expect(await db().auditLog.count({ where: { action: "photo.visibility" } })).toBe(2);
  });

  it("the cover is always shown: hiding it is refused, making a hidden photo the cover shows it", async () => {
    const owner = await makeOwner();
    await importStarterCatalog(SYSTEM_ACTOR, { skus: ["ADL-SHEIKH-01"] }, { now: NOW });
    await hideStarterExtraPhotos();
    const [cover, extra] = await photosOf("ADL-SHEIKH-01");
    await expectDomainError(setPhotoVisibility(owner, { photoId: cover!.id, visible: false }), "CONFLICT");
    expect(await setPhotoVisibility(owner, { photoId: extra!.id, visible: false })).toEqual({ changed: false });
    await setCoverPhoto(owner, { photoId: extra!.id });
    expect(await db().productPhoto.findUniqueOrThrow({ where: { id: extra!.id } })).toMatchObject({ isCover: true, isVisible: true });
    await expectDomainError(setPhotoVisibility(await makeCustomer(), { photoId: extra!.id, visible: false }), "FORBIDDEN");
  });
});
