// Preloaded once per `bun test` run (see bunfig.toml): builds a fresh database from the SQL migrations.
import { SQL } from "bun";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DB_NAME = "costume_rental_test"; // fixed on purpose: this setup may DROP it, so it must never match a real DB
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://postgres@127.0.0.1:54329/postgres";

const admin = new SQL({ url: adminUrl, max: 1 });
await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
// Interleaved conflicting inserts into an exclusion-constrained table are resolved as "deadlock detected" after
// deadlock_timeout (default 1 s per victim). Detect it quickly in tests; this changes timing only, not behaviour.
await admin.unsafe(`ALTER DATABASE ${DB_NAME} SET deadlock_timeout = '50ms'`);
await admin.close();

const testUrl = new URL(adminUrl);
testUrl.pathname = `/${DB_NAME}`;
process.env.TEST_DATABASE_URL = testUrl.toString();

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "prisma", "migrations");
const db = new SQL({ url: process.env.TEST_DATABASE_URL, max: 1 });
for (const name of readdirSync(migrationsDir).sort()) {
  await db.unsafe(readFileSync(join(migrationsDir, name, "migration.sql"), "utf8"));
}
await db.close();
