import { afterEach, describe, expect, it } from "vitest";
import { SYSTEM_ACTOR } from "@/server/auth/actor";
import { setStorageOverride, type ObjectStorage } from "@/server/integrations/storage";
import { applyOwnerPriceSheets, importStarterCatalog, prepareCatalogForTesting20261201, publishStarterAtZero } from "@/server/services/starter-catalog";
import { listProducts } from "@/server/services/storefront";
import { db, NOW, resetDb } from "./helpers";

/**
 * Owner 01.12.2026 (D-085, D-086): «минимальную цену 1… протестировать покупку», «Сделай всем как мышке», «я и в
 * мышке не могу на дату нажать… дорабатывай все».
 */
afterEach(() => setStorageOverride(undefined));

describe("the catalog ready for testing (D-085, D-086)", () => {
  it("the mouse's prices where the rent is 0, 1 ₴ to buy, one unit each (inflatable marked checked), once", async () => {
    await resetDb();
    expect(await prepareCatalogForTesting20261201(NOW)).toEqual({ ran: false }); // no mouse price yet
    setStorageOverride(new (class implements ObjectStorage { async put() {} })());
    await importStarterCatalog(SYSTEM_ACTOR, { skus: ["ADL-SANTA-01", "INF-MOUSE-01"] }, { now: NOW });
    await applyOwnerPriceSheets();
    await publishStarterAtZero(NOW);

    expect(await prepareCatalogForTesting20261201(NOW)).toEqual({ ran: true, rent: 1, sale: 2, units: ["SANTA-01-001", "MOUSE-01-001"] });
    expect(await prepareCatalogForTesting20261201(NOW)).toEqual({ ran: false });
    const santa = await db().product.findUniqueOrThrow({ where: { sku: "ADL-SANTA-01" } });
    const mouse = await db().product.findUniqueOrThrow({ where: { sku: "INF-MOUSE-01" } });
    expect(santa).toMatchObject({ dayPrice: 50_000, salePrice: 100, deposit: 0 });
    expect(santa.quantityPrices).toEqual(mouse.quantityPrices); // 2 → 900, 3 → 1200, 4 → 1400, like the mouse
    expect(mouse).toMatchObject({ dayPrice: 50_000, salePrice: 100 }); // the owner's 500 ₴ stays

    const units = await db().costumeUnit.findMany({ orderBy: { inventoryNumber: "asc" }, select: { inventoryNumber: true, state: true, techStatus: true } });
    expect(units).toEqual([
      { inventoryNumber: "MOUSE-01-001", state: "AVAILABLE", techStatus: "OK" }, // inflatable: bookable for the test
      { inventoryNumber: "SANTA-01-001", state: "AVAILABLE", techStatus: "UNCHECKED" },
    ]);
    const cards = await listProducts({});
    expect(cards.find((c) => c.slug === santa.slug)).toMatchObject({ priceFrom: 50_000, salePrice: 100 });
  });
});
