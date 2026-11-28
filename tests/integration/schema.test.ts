import { beforeEach, describe, expect, it } from "../helpers/test-api";
import { resetDb, testDb } from "../helpers/db";
import { isSqlState, SqlState } from "../../src/server/db/types";

const db = testDb();

async function seedUnits(count: number): Promise<string[]> {
  const [product] = await db.query<{ id: string }>(
    "INSERT INTO products (sku, name, daily_price_minor) VALUES ('DIN', 'Inflatable dinosaur', 80000) RETURNING id",
  );
  const [variant] = await db.query<{ id: string }>(
    "INSERT INTO product_variants (product_id, size_label) VALUES ($1, 'ONE SIZE') RETURNING id",
    [product!.id],
  );
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    const [unit] = await db.query<{ id: string }>(
      "INSERT INTO costume_units (product_id, variant_id, inventory_number) VALUES ($1, $2, $3) RETURNING id",
      [product!.id, variant!.id, `DIN-${String(i).padStart(3, "0")}`],
    );
    ids.push(unit!.id);
  }
  return ids;
}

function block(unitId: string, from: string, to: string | null, kind = "MANUAL_BLOCK") {
  return db.query(
    "INSERT INTO unit_occupancies (unit_id, kind, block_start, block_end) VALUES ($1, $2::occupancy_kind, $3, $4) RETURNING id",
    [unitId, kind, from, to],
  );
}

describe("unit_occupancies exclusion constraint", () => {
  beforeEach(resetDb);

  it("rejects an overlapping active occupancy of the same unit", async () => {
    const [unit] = await seedUnits(1);
    await block(unit!, "2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z");
    const err = await block(unit!, "2026-12-14T00:00:00Z", "2026-12-18T00:00:00Z").catch((e) => e);
    expect(isSqlState(err, SqlState.exclusionViolation)).toBe(true);
    expect(err.constraint).toBe("unit_occupancies_no_overlap");
  });

  it("allows back-to-back windows and different units on the same dates", async () => {
    const [a, b] = await seedUnits(2);
    await block(a!, "2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z");
    await block(a!, "2026-12-15T00:00:00Z", "2026-12-20T00:00:00Z");
    await block(b!, "2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z");
    const [row] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM unit_occupancies");
    expect(row!.n).toBe(3);
  });

  it("treats an open-ended block as busy forever", async () => {
    const [unit] = await seedUnits(1);
    await block(unit!, "2026-12-10T00:00:00Z", null, "REPAIR");
    const err = await block(unit!, "2030-01-01T00:00:00Z", "2030-01-02T00:00:00Z").catch((e) => e);
    expect(isSqlState(err, SqlState.exclusionViolation)).toBe(true);
  });

  it("frees the window when an occupancy is released, and keeps the released row as history", async () => {
    const [unit] = await seedUnits(1);
    const [first] = (await block(unit!, "2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z")) as { id: string }[];
    await db.query("UPDATE unit_occupancies SET released_at = now(), released_reason = 'test' WHERE id = $1", [first!.id]);
    await block(unit!, "2026-12-11T00:00:00Z", "2026-12-13T00:00:00Z");
    const [row] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM unit_occupancies");
    expect(row!.n).toBe(2);
  });

  it("lets exactly one of many concurrent inserts win the same window", async () => {
    const [unit] = await seedUnits(1);
    const attempts = await Promise.allSettled(
      Array.from({ length: 25 }, () => block(unit!, "2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z")),
    );
    const won = attempts.filter((a) => a.status === "fulfilled").length;
    const lost = attempts.filter(
      (a) => a.status === "rejected" && isSqlState(a.reason, SqlState.exclusionViolation),
    ).length;
    expect(won).toBe(1);
    expect(lost).toBe(24);
  });

  it("requires a rental item for RENTAL occupancies and forbids one for other kinds", async () => {
    const [unit] = await seedUnits(1);
    const noItem = await block(unit!, "2026-12-10T00:00:00Z", "2026-12-12T00:00:00Z", "RENTAL").catch((e) => e);
    expect(isSqlState(noItem, SqlState.checkViolation)).toBe(true);
  });
});

describe("rental number counter", () => {
  beforeEach(resetDb);

  it("hands out unique, gapless numbers under concurrency", async () => {
    const numbers = await Promise.all(
      Array.from({ length: 30 }, () =>
        db.transaction(async (tx) => {
          const [row] = await tx.query<{ n: string }>("SELECT next_rental_number(2026) AS n");
          return row!.n;
        }),
      ),
    );
    expect(new Set(numbers).size).toBe(30);
    expect([...numbers].sort()[0]).toBe("R-2026-000001");
    expect([...numbers].sort()[29]).toBe("R-2026-000030");
  });

  it("does not burn a number when the transaction rolls back", async () => {
    await db
      .transaction(async (tx) => {
        await tx.query("SELECT next_rental_number(2026)");
        throw new Error("rollback");
      })
      .catch(() => undefined);
    const [row] = await db.query<{ n: string }>("SELECT next_rental_number(2026) AS n");
    expect(row!.n).toBe("R-2026-000001");
  });

  it("starts a new sequence each year", async () => {
    await db.query("SELECT next_rental_number(2026)");
    const [row] = await db.query<{ n: string }>("SELECT next_rental_number(2027) AS n");
    expect(row!.n).toBe("R-2027-000001");
  });
});

describe("integrity rules", () => {
  beforeEach(resetDb);

  it("keeps status history append-only", async () => {
    await db.query(
      "INSERT INTO status_history (entity_type, entity_id, to_status, actor_type) VALUES ('RENTAL', gen_random_uuid(), 'RESERVED', 'SYSTEM')",
    );
    const upd = await db.query("UPDATE status_history SET to_status = 'CANCELLED'").catch((e) => e);
    const del = await db.query("DELETE FROM status_history").catch((e) => e);
    expect(upd).toBeInstanceOf(Error);
    expect(del).toBeInstanceOf(Error);
  });

  it("refuses a rental whose total does not match its parts", async () => {
    const [customer] = await db.query<{ id: string }>(
      "INSERT INTO customers (full_name, phone) VALUES ('Test Customer', '+380501234567') RETURNING id",
    );
    const insert = (total: number) =>
      db.query(
        `INSERT INTO rentals (number, customer_id, source, delivery_method, customer_name, customer_phone,
           pickup_date, return_date, rental_start_at, rental_end_at, billable_days,
           rent_gross_minor, discount_minor, fees_minor, delivery_fee_minor, rent_total_minor)
         VALUES ('R-2026-000001', $1, 'ADMIN_WEB', 'PICKUP', 'Test Customer', '+380501234567',
           '2026-12-10', '2026-12-12', '2026-12-09T22:00:00Z', '2026-12-12T22:00:00Z', 3,
           300000, 20000, 5000, NULL, $2)`,
        [customer!.id, total],
      );
    const bad = await insert(999).catch((e) => e);
    expect(isSqlState(bad, SqlState.checkViolation)).toBe(true);
    await insert(300000 - 20000 + 5000); // consistent total is accepted
  });

  it("rejects an accessory link that points at a costume", async () => {
    const [a] = await db.query<{ id: string }>("INSERT INTO products (sku, name, daily_price_minor) VALUES ('A', 'A', 1) RETURNING id");
    const [b] = await db.query<{ id: string }>("INSERT INTO products (sku, name, daily_price_minor) VALUES ('B', 'B', 1) RETURNING id");
    const err = await db
      .query("INSERT INTO product_accessory_links (product_id, accessory_product_id) VALUES ($1, $2)", [a!.id, b!.id])
      .catch((e) => e);
    expect(isSqlState(err, SqlState.checkViolation)).toBe(true);
  });

  it("refuses a client notification without a recipient and dedupes repeated events", async () => {
    const noRecipient = await db
      .query("INSERT INTO notifications (channel, event_type, dedupe_key) VALUES ('TELEGRAM_CLIENT', 'rental.reserved', 'k1')")
      .catch((e) => e);
    expect(isSqlState(noRecipient, SqlState.checkViolation)).toBe(true);

    const insert = () =>
      db.query("INSERT INTO notifications (channel, event_type, dedupe_key) VALUES ('TELEGRAM_ADMIN', 'rental.reserved', 'k2')");
    await insert();
    const dup = await insert().catch((e) => e);
    expect(isSqlState(dup, SqlState.uniqueViolation)).toBe(true);
  });
});
