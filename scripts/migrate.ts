// Applies prisma/migrations/*/migration.sql that are not applied yet, in name order, each in its own transaction.
// Safe to run on every start: applied names are recorded in schema_migrations, and an advisory lock stops two
// instances from migrating at the same time. Run: bun run db:migrate (needs DATABASE_URL).
import { SQL } from "bun";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATION_LOCK_KEY = 7_302_611_001; // arbitrary constant, only has to be the same for every instance

export async function migrate(url: string, migrationsDir: string, log: (msg: string) => void = console.log) {
  const sql = new SQL({ url, max: 1 });
  try {
    await sql.unsafe(`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`);
    await sql.unsafe(
      `CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const done = new Set(
      ((await sql.unsafe(`SELECT name FROM schema_migrations`)) as { name: string }[]).map((r) => r.name),
    );
    const names = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    const applied: string[] = [];
    for (const name of names) {
      if (done.has(name)) continue;
      const text = readFileSync(join(migrationsDir, name, "migration.sql"), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
        await tx.unsafe(`INSERT INTO schema_migrations (name) VALUES ($1)`, [name]);
      });
      log(`applied migration ${name}`);
      applied.push(name);
    }
    if (applied.length === 0) log("database schema is up to date");
    return applied;
  } finally {
    await sql.unsafe(`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`).catch(() => {});
    await sql.close();
  }
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url)) {
    console.error("DATABASE_URL is not set or does not start with postgres:// or postgresql://");
    process.exit(1);
  }
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "prisma", "migrations");
  try {
    await migrate(url, dir);
  } catch (err) {
    // Never print the URL: it contains the database password.
    console.error("migration failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
