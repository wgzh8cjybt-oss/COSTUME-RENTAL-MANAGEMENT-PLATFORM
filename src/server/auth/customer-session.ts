import type { Customer } from "@/generated/prisma/client";
import { getPrisma } from "@/server/db/client";
import { DomainError } from "@/server/errors";
import type { Actor } from "./actor";
import { verifyInitData, type TelegramUser } from "./telegram-init-data";

/** Mini App requests carry `Authorization: tma <initData>`; verified on every request (stateless). */
export function readInitData(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const [scheme, ...rest] = header.split(" ");
  if (scheme?.toLowerCase() !== "tma" || rest.length === 0) return null;
  return rest.join(" ");
}

/**
 * Owner 30.11.2026 (D-065): the client bot and the Mini App speak Ukrainian to everyone, whatever the
 * Telegram language. The Russian texts stay prepared but are not chosen automatically.
 */
export function localeFromTelegram(languageCode: string | undefined): "uk" {
  void languageCode;
  return "uk";
}

async function upsertCustomer(user: TelegramUser): Promise<Customer> {
  const telegramId = BigInt(user.id);
  return getPrisma().customer.upsert({
    where: { telegramId },
    create: {
      telegramId,
      firstName: user.first_name ?? null,
      lastName: user.last_name ?? null,
      username: user.username ?? null,
      locale: localeFromTelegram(user.language_code),
      source: "MINI_APP",
    },
    // Names may change in Telegram; the chosen locale is kept once stored.
    update: { firstName: user.first_name ?? null, lastName: user.last_name ?? null, username: user.username ?? null },
  });
}

export async function authenticateCustomer(
  request: Request,
  opts: { now?: Date } = {},
): Promise<{ actor: Actor & { type: "CUSTOMER" }; customer: Customer }> {
  const token = process.env.TELEGRAM_CLIENT_BOT_TOKEN;
  if (!token) throw new DomainError("NOT_CONFIGURED", "Telegram client bot is not configured yet");
  const raw = readInitData(request);
  if (!raw) throw new DomainError("UNAUTHENTICATED", "Open the app from Telegram");
  const data = verifyInitData(raw, token, { now: opts.now });
  const customer = await upsertCustomer(data.user);
  return { actor: { type: "CUSTOMER", customerId: customer.id }, customer };
}
