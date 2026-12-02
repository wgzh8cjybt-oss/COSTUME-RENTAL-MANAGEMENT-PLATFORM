import { beforeEach, describe, expect, it } from "vitest";
import { listProductsForAdmin } from "@/server/services/catalog-admin";
import { book, configure, db, makeCostume, makeCustomer, makeOwner, pickupBooking, resetDb } from "./helpers";

/** Owner 01.12.2026 (D-088): «Нету еще загальной кількості товару в админке… сколько его всего, чтобы там указывалось». */
describe("total quantity per costume in the panel (D-088)", () => {
  beforeEach(resetDb);

  it("counts the pieces we own: booked ones count, written-off and sold ones do not", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const costume = await makeCostume(owner, { units: 2, sizes: ["S", "M"] }); // 4 pieces
    await book(await makeCustomer(), pickupBooking(costume.variant("S")));
    await db().costumeUnit.update({ where: { id: costume.units.M![0]! }, data: { state: "RETIRED" } });
    await db().costumeUnit.update({ where: { id: costume.units.M![1]! }, data: { state: "SOLD" } });

    const row = (await listProductsForAdmin(owner)).find((p) => p.id === costume.product.id);
    expect(row).toMatchObject({ stock: 2, units: 4 });
    expect(row!.unitsAvailable).toBeLessThanOrEqual(2);
  });
});
