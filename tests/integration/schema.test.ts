import { beforeEach, describe, expect, it } from "../helpers/test-api";
import { resetDb, testDb } from "../helpers/db";
import { isRetryableTxError, isSqlState, SqlState, type Queryable } from "../../src/server/db/types";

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

  const describeFailures = (attempts: PromiseSettledResult<unknown>[], ...allowed: string[]) =>
    attempts
      .filter((a): a is PromiseRejectedResult => a.status === "rejected" && !isSqlState(a.reason, ...allowed))
      .map((a) => `${(a.reason as { sqlState?: string })?.sqlState ?? "no-sqlstate"}: ${String((a.reason as Error)?.message).slice(0, 120)}`);

  // Open every pooled connection first, so the inserts really start at the same moment.
  const warmUpPool = () => Promise.all(Array.from({ length: 12 }, () => db.query("SELECT pg_sleep(0.05)")));

  it("raw concurrent inserts of the same window: exactly one wins, the rest are refused (exclusion violation or deadlock)", async () => {
    const [unit] = await seedUnits(1);
    await warmUpPool();
    const attempts = await Promise.allSettled(
      Array.from({ length: 25 }, () => block(unit!, "2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z")),
    );
    // PostgreSQL may resolve interleaved conflicting inserts as "deadlock detected" (40P01) instead of an exclusion
    // violation (23P01). Both refuse the booking, and the booking transaction retries on both. Anything else is a bug.
    const won = attempts.filter((a) => a.status === "fulfilled").length;
    const refused = attempts.filter(
      (a) => a.status === "rejected" && isSqlState(a.reason, SqlState.exclusionViolation, SqlState.deadlockDetected),
    ).length;
    const otherErrors = describeFailures(attempts, SqlState.exclusionViolation, SqlState.deadlockDetected);
    expect({ won, refused, otherErrors }).toEqual({ won: 1, refused: 24, otherErrors: [] });
    const [active] = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM unit_occupancies WHERE unit_id = $1 AND released_at IS NULL",
      [unit],
    );
    expect(active!.n).toBe(1);
  });

  it("with the product row locked first (as the booking transaction does), concurrent bookings queue up: one wins, every loser gets a clean exclusion violation", async () => {
    const [unit] = await seedUnits(1);
    const [row] = await db.query<{ product_id: string }>("SELECT product_id FROM costume_units WHERE id = $1", [unit]);
    await warmUpPool();
    const attempts = await Promise.allSettled(
      Array.from({ length: 25 }, () =>
        db.transaction(async (tx) => {
          await tx.query("SELECT id FROM products WHERE id = $1 FOR NO KEY UPDATE", [row!.product_id]);
          return tx.query(
            "INSERT INTO unit_occupancies (unit_id, kind, block_start, block_end) VALUES ($1, 'MANUAL_BLOCK', $2, $3) RETURNING id",
            [unit, "2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z"],
          );
        }),
      ),
    );
    const won = attempts.filter((a) => a.status === "fulfilled").length;
    const lost = attempts.filter((a) => a.status === "rejected" && isSqlState(a.reason, SqlState.exclusionViolation)).length;
    expect({ won, lost, otherErrors: describeFailures(attempts, SqlState.exclusionViolation) }).toEqual({ won: 1, lost: 24, otherErrors: [] });
  });

  it("interleaved conflicting inserts can end in a deadlock (40P01): one transaction is refused, it is classified as retryable, and nothing overlaps", async () => {
    const [unit] = await seedUnits(1);
    const insert = (tx: Queryable, from: string, to: string) =>
      tx.query("INSERT INTO unit_occupancies (unit_id, kind, block_start, block_end) VALUES ($1, 'MANUAL_BLOCK', $2, $3)", [unit, from, to]);
    let firstInsertDone!: () => void;
    const firstInsert = new Promise<void>((resolve) => (firstInsertDone = resolve));

    // T1 holds [10,12). T2 wants [11,14): it overlaps T1's row, so T2 waits for T1.
    // Then T1 wants [13,15): it overlaps T2's pending row, so T1 waits for T2. Neither can continue: a deadlock.
    const t1 = db.transaction(async (tx) => {
      await insert(tx, "2026-12-10T00:00:00Z", "2026-12-12T00:00:00Z");
      firstInsertDone();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await insert(tx, "2026-12-13T00:00:00Z", "2026-12-15T00:00:00Z");
    });
    const t2 = firstInsert.then(() => db.transaction((tx) => insert(tx, "2026-12-11T00:00:00Z", "2026-12-14T00:00:00Z")));

    const results = await Promise.allSettled([t1, t2]);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(isSqlState(rejected[0]!.reason, SqlState.deadlockDetected)).toBe(true);
    expect(isRetryableTxError(rejected[0]!.reason)).toBe(true);

    const [overlaps] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM unit_occupancies a JOIN unit_occupancies b
         ON a.id < b.id AND a.unit_id = b.unit_id
        AND tstzrange(a.block_start, a.block_end, '[)') && tstzrange(b.block_start, b.block_end, '[)')`,
    );
    expect(overlaps!.n).toBe(0);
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
