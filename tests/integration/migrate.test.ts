import { SQL } from "bun";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "../../scripts/migrate";
import { afterAll, beforeAll, describe, expect, it } from "../helpers/test-api";

const DB_NAME = "costume_rental_migrate_test"; // fixed throw-away name, dropped by this test
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://postgres@127.0.0.1:54329/postgres";
const dbUrl = (() => {
  const u = new URL(adminUrl);
  u.pathname = `/${DB_NAME}`;
  return u.toString();
})();
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "prisma", "migrations");

async function admin(query: string) {
  const sql = new SQL({ url: adminUrl, max: 1 });
  try {
    await sql.unsafe(query);
  } finally {
    await sql.close();
  }
}

describe("scripts/migrate", () => {
  beforeAll(async () => {
    await admin(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${DB_NAME}`);
  });
  afterAll(async () => {
    await admin(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  });

  it("applies every migration on an empty database, then nothing on the second run", async () => {
    const logs: string[] = [];
    const first = await migrate(dbUrl, migrationsDir, (m) => logs.push(m));
    expect(first.length).toBeGreaterThan(0);
    expect(first).toEqual([...first].sort());

    const second = await migrate(dbUrl, migrationsDir, () => {});
    expect(second).toEqual([]);

    const sql = new SQL({ url: dbUrl, max: 1 });
    try {
      const rows = (await sql.unsafe(`SELECT name FROM schema_migrations ORDER BY name`)) as { name: string }[];
      expect(rows.map((r) => r.name)).toEqual(first);
      const t = (await sql.unsafe(
        `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('unit_occupancies','notifications','telegram_updates')`,
      )) as { n: number }[];
      expect(t[0]!.n).toBe(3);
    } finally {
      await sql.close();
    }
  });

  it("two instances started at once do not apply a migration twice", async () => {
    await admin(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${DB_NAME}`);
    const [a, b] = await Promise.all([
      migrate(dbUrl, migrationsDir, () => {}),
      migrate(dbUrl, migrationsDir, () => {}),
    ]);
    expect(a.length + b.length).toBeGreaterThan(0);
    expect([...a, ...b].sort()).toEqual([...new Set([...a, ...b])].sort());
    expect(Math.min(a.length, b.length)).toBe(0);
  });
});
