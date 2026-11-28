import { createBunDb } from "../../src/server/db/bun-sql";
import type { Db } from "../../src/server/db/types";

let shared: Db | undefined;

/** Shared connection pool for the test database created by tests/helpers/setup.ts. */
export function testDb(): Db {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is not set: tests/helpers/setup.ts did not run (use `bun test`).");
  return (shared ??= createBunDb(url, { max: 12 }));
}

/** Empties every table so each test starts from nothing. TRUNCATE does not fire row triggers. */
export async function resetDb(): Promise<void> {
  const db = testDb();
  const tables = await db.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  const list = tables.map((t) => `"${t.tablename}"`).join(", ");
  await db.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}
