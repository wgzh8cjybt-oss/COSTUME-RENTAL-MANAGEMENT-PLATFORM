import { afterEach, describe, expect, it } from "vitest";
import { SYSTEM_ACTOR } from "@/server/auth/actor";
import { setStorageOverride, type ObjectStorage } from "@/server/integrations/storage";
import { applyOwnerPriceSheets, applyTestPrices20261201, importStarterCatalog, publishStarterAtZero } from "@/server/services/starter-catalog";
import { listProducts } from "@/server/services/storefront";
import { db, NOW, resetDb } from "./helpers";

/** Owner 01.12.2026 (D-085): «поставим пока все минимальную цену 1… протестировать покупку и заполнение данных». */
afterEach(() => setStorageOverride(undefined));

describe("1 ₴ test prices (D-085)", () => {
  it("1 ₴ where the rent is 0 and as the sale price where there is none, once; the owner's prices and deposits stay", async () => {
    await resetDb();
    expect(await applyTestPrices20261201()).toEqual({ ran: false }); // nothing in the catalog yet
    setStorageOverride(new (class implements ObjectStorage { async put() {} })());
    await importStarterCatalog(SYSTEM_ACTOR, { skus: ["ADL-SANTA-01", "INF-MOUSE-01"] }, { now: NOW });
    await applyOwnerPriceSheets();
    await publishStarterAtZero(NOW);

    expect(await applyTestPrices20261201()).toEqual({ ran: true, rent: 1, sale: 2 });
    expect(await applyTestPrices20261201()).toEqual({ ran: false });
    const santa = await db().product.findUniqueOrThrow({ where: { sku: "ADL-SANTA-01" } });
    const mouse = await db().product.findUniqueOrThrow({ where: { sku: "INF-MOUSE-01" } });
    expect(santa).toMatchObject({ dayPrice: 100, salePrice: 100, deposit: 0 });
    expect(mouse).toMatchObject({ dayPrice: 50_000, salePrice: 100 }); // the owner's 500 ₴ stays
    const cards = await listProducts({});
    expect(cards.find((c) => c.slug === santa.slug)).toMatchObject({ priceFrom: 100, salePrice: 100 });
  });
});
