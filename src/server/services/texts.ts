import { z } from "zod";
import type { Locale } from "@/generated/prisma/enums";
import { getPrisma } from "@/server/db/client";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { parseInput } from "@/server/validation";
import { audit } from "./audit";

/**
 * Admin-editable texts per locale (SPEC §2, D-013): rental terms, return and deposit rules,
 * later notification templates. Missing texts are reported as null — the UI says so honestly.
 */
export const PUBLIC_TEXT_KEYS = ["terms.rental", "terms.return", "terms.deposit", "terms.delivery"] as const;

export async function getTexts(keys: readonly string[], locale: Locale): Promise<Record<string, string | null>> {
  const rows = await getPrisma().textEntry.findMany({ where: { key: { in: [...keys] }, locale: { in: [locale, "uk"] } } });
  const out: Record<string, string | null> = {};
  for (const key of keys) {
    out[key] = rows.find((r) => r.key === key && r.locale === locale)?.value
      ?? rows.find((r) => r.key === key && r.locale === "uk")?.value
      ?? null;
  }
  return out;
}

export const setTextInput = z.object({
  key: z.string().regex(/^[a-z0-9_.]{3,80}$/),
  locale: z.enum(["uk", "ru"]),
  value: z.string().trim().min(1).max(20_000),
});

export async function setText(actor: Actor, raw: z.input<typeof setTextInput>) {
  const input = parseInput(setTextInput, raw);
  await authorize(actor, Permission.SETTINGS_MANAGE, "text.set");
  const db = getPrisma();
  const row = await db.textEntry.upsert({
    where: { key_locale: { key: input.key, locale: input.locale } },
    create: input,
    update: { value: input.value },
  });
  await audit(db, actor, "text.set", { type: "TextEntry", id: `${input.key}:${input.locale}` });
  return row;
}
