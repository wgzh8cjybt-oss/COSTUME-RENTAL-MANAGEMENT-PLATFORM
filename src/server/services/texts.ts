import { z } from "zod";
import type { Locale } from "@/generated/prisma/enums";
import { getPrisma } from "@/server/db/client";
import { SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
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

export type PublicTextKey = (typeof PUBLIC_TEXT_KEYS)[number];

/** The owner edits the terms customers see in «Умови» (D-081); Ukrainian, shown to everyone (D-065). */
export async function setPublicText(actor: Actor, raw: { key: string; value: string }) {
  if (!(PUBLIC_TEXT_KEYS as readonly string[]).includes(raw.key)) throw new DomainError("VALIDATION", "Unknown text");
  return setText(actor, { key: raw.key, locale: "uk", value: raw.value });
}

const RETURN_TERMS = [
  "• Поверніть костюм не пізніше дати, вказаної в бронюванні, — бот нагадає заздалегідь.",
  "• Самовивіз: поверніть костюм за адресою видачі в узгоджений час.",
  "• Нова Пошта: здайте посилку у відділенні не пізніше останнього дня оренди — ТТН для повернення надішлемо в боті.",
  "• Поверніть костюм у повній комплектації, як отримали.",
  "• Не встигаєте вчасно? Напишіть нам заздалегідь — домовимося.",
].join("\n");
const DELIVERY_TERMS = [
  "• Самовивіз — за адресою та в час, які ви обираєте при оформленні.",
  "• Нова Пошта — у відділення або поштомат по всій Україні. Відправляємо заздалегідь, щоб костюм прийшов до початку оренди; номер ТТН надійде в бот.",
  "• Вартість доставки — за тарифами Нової Пошти. Можлива оплата при отриманні (післяплата).",
].join("\n");
const RENTAL_TERMS = (price: string, pay: string) => [
  `• Ціна за добу та ${price} вказані в картці костюма, підсумок — у кошику перед оформленням.`,
  "• Бронювання підтверджується одразу, якщо костюм вільний на ваші дати: за вами закріплюється конкретний костюм.",
  "• Термін оренди — з дати отримання до дати повернення, які ви обираєте при оформленні.",
  pay,
  "• Плани змінилися? Напишіть нам у «Підтримку» — допоможемо змінити дати або скасувати бронювання.",
].join("\n");

/**
 * Example terms (owner 01.12.2026: «пропиши условия, хотя бы пример условий», D-081): how the service works,
 * without amounts, deadlines or penalties nobody set — prices and deposits are in each costume card. The
 * owner reads and edits them in the panel («Налаштування» → «Умови для клієнтів»). The deposit as the owner put it
 * on 02.12.2026 (D-096): paid with the rent at once, returned after the check, kept if the costume is damaged.
 */
export const EXAMPLE_TERMS: Record<PublicTextKey, string> = {
  "terms.rental": RENTAL_TERMS("завдаток", "• Оренду й завдаток сплачуєте разом, одразу — як саме, підкажемо в чаті."),
  "terms.return": RETURN_TERMS,
  "terms.deposit": [
    "• Завдаток — гарантія збереження костюма, а не оплата оренди. Його розмір вказано в картці костюма.",
    "• Завдаток сплачуєте разом з орендою, одразу.",
    "• Після повернення ми перевіряємо комплектність і стан костюма. Якщо все гаразд — повертаємо завдаток повністю.",
    "• Якщо костюм пошкоджено або бракує деталей, завдаток не повертається — повністю або частково, на ремонт чи заміну; суму й причину повідомимо.",
  ].join("\n"),
  "terms.delivery": DELIVERY_TERMS,
};

/**
 * Earlier example texts, kept only to recognise an untouched example in the database: the first one with «застава»
 * (D-081) and the «завдаток» wording of D-087.
 */
export const EARLIER_EXAMPLE_TERMS: Array<Record<PublicTextKey, string>> = [
  {
    "terms.rental": RENTAL_TERMS("застава", "• Оплату оренди та заставу вносите до отримання костюма — як саме, підкажемо в чаті."),
    "terms.return": RETURN_TERMS,
    "terms.deposit": [
      "• Застава — гарантія збереження костюма, а не оплата оренди. Її розмір вказано в картці костюма.",
      "• Після повернення ми перевіряємо комплектність і стан костюма та повертаємо заставу.",
      "• Якщо костюм пошкоджено, сильно забруднено або бракує деталей, частину застави можемо утримати на ремонт, чистку чи заміну — суму й причину повідомимо.",
    ].join("\n"),
    "terms.delivery": DELIVERY_TERMS,
  },
  {
    "terms.rental": RENTAL_TERMS("завдаток", "• Оплату оренди та завдаток вносите до отримання костюма — як саме, підкажемо в чаті."),
    "terms.return": RETURN_TERMS,
    "terms.deposit": [
      "• Завдаток — гарантія збереження костюма, а не оплата оренди. Його розмір вказано в картці костюма.",
      "• Після повернення ми перевіряємо комплектність і стан костюма та повертаємо завдаток.",
      "• Якщо костюм пошкоджено, сильно забруднено або бракує деталей, частину завдатку можемо утримати на ремонт, чистку чи заміну — суму й причину повідомимо.",
    ].join("\n"),
    "terms.delivery": DELIVERY_TERMS,
  },
];

const EXAMPLE_MARKER = "texts.example_terms";

/** Puts the example terms where nothing is written yet — once per database; the owner's texts are never replaced. */
export async function fillExampleTerms(): Promise<{ filled: PublicTextKey[] }> {
  return getPrisma().$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('example-terms'))`;
    if (await tx.auditLog.findFirst({ where: { action: EXAMPLE_MARKER }, select: { id: true } })) return { filled: [] };
    const have = new Set((await tx.textEntry.findMany({ where: { key: { in: [...PUBLIC_TEXT_KEYS] }, locale: "uk" }, select: { key: true } })).map((r) => r.key));
    const filled = PUBLIC_TEXT_KEYS.filter((key) => !have.has(key));
    for (const key of filled) await tx.textEntry.create({ data: { key, locale: "uk", value: EXAMPLE_TERMS[key] } });
    await audit(tx, SYSTEM_ACTOR, EXAMPLE_MARKER, null, { filled, reason: "owner 01.12.2026: пропиши условия, хотя бы пример" });
    return { filled };
  });
}

const REWORD_MARKER = "texts.example_terms_v3";

/**
 * Once per database (D-087, D-096): an example text nobody edited (any earlier wording) gets the current wording.
 * A text the owner wrote stays as written — `kept` lists the ones that still say «застав…» so the log shows what to
 * look at.
 */
export async function rewordExampleTerms(): Promise<{ reworded: PublicTextKey[]; kept: PublicTextKey[] }> {
  return getPrisma().$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('example-terms'))`;
    if (await tx.auditLog.findFirst({ where: { action: REWORD_MARKER }, select: { id: true } })) return { reworded: [], kept: [] };
    const rows = await tx.textEntry.findMany({ where: { key: { in: [...PUBLIC_TEXT_KEYS] }, locale: "uk" } });
    const reworded: PublicTextKey[] = [];
    const kept: PublicTextKey[] = [];
    for (const row of rows) {
      const key = row.key as PublicTextKey;
      const untouched = EARLIER_EXAMPLE_TERMS.some((earlier) => earlier[key] === row.value);
      if (untouched && row.value !== EXAMPLE_TERMS[key]) {
        await tx.textEntry.update({ where: { key_locale: { key, locale: "uk" } }, data: { value: EXAMPLE_TERMS[key] } });
        reworded.push(key);
      } else if (!untouched && /застав/i.test(row.value)) kept.push(key);
    }
    await audit(tx, SYSTEM_ACTOR, REWORD_MARKER, null, { reworded, kept, reason: "owner 01–02.12.2026: завдаток — разом з орендою, повертається після перевірки" });
    return { reworded, kept };
  });
}
