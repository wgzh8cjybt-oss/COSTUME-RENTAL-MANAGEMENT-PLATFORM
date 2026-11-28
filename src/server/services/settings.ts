import type { Queryable } from "../db/types";

/** Reads one admin-editable setting (jsonb). Returns null when the admin has not set it: never invent a default here. */
export async function getSetting(db: Queryable, key: string): Promise<unknown> {
  const [row] = await db.query<{ value: unknown }>("SELECT value FROM business_settings WHERE key = $1", [key]);
  return row?.value ?? null;
}

export async function setSetting(db: Queryable, key: string, value: unknown, adminId: string | null = null): Promise<void> {
  await db.query(
    `INSERT INTO business_settings (key, value, updated_by) VALUES ($1, $2::text::jsonb, $3::uuid)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, JSON.stringify(value), adminId],
  );
}
