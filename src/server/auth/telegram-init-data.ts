import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { DomainError } from "@/server/errors";

/**
 * Server-side validation of Telegram Mini App initData (SPEC §20).
 * Algorithm (Telegram "Validating data received via the Mini App"; core.telegram.org is not
 * reachable from the dev environment, so it was cross-checked against the source of
 * @telegram-apps/init-data-node 2.0.10 — D-037):
 *   secret = HMAC_SHA256(key = "WebAppData", message = botToken)
 *   dataCheckString = all fields except `hash`, as "key=value", sorted, joined with "\n"
 *   valid  ⇔ hex(HMAC_SHA256(key = secret, message = dataCheckString)) == hash
 * The Telegram user id is trusted ONLY after this check — never from the request body.
 */
export const DEFAULT_INIT_DATA_MAX_AGE_SECONDS = 24 * 60 * 60;

const telegramUser = z.object({
  id: z.number().int().positive(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  username: z.string().optional(),
  language_code: z.string().optional(),
  is_bot: z.boolean().optional(),
});
export type TelegramUser = z.infer<typeof telegramUser>;

export type VerifiedInitData = {
  user: TelegramUser;
  authDate: Date;
  queryId?: string;
  startParam?: string;
};

export function computeInitDataHash(dataCheckString: string, botToken: string): string {
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  return createHmac("sha256", secret).update(dataCheckString).digest("hex");
}

export function buildDataCheckString(params: URLSearchParams): string {
  const pairs: string[] = [];
  params.forEach((value, key) => {
    if (key !== "hash") pairs.push(`${key}=${value}`);
  });
  return pairs.sort().join("\n");
}

export function verifyInitData(
  raw: string,
  botToken: string,
  opts: { maxAgeSeconds?: number; now?: Date } = {},
): VerifiedInitData {
  const unauthenticated = (reason: string) => new DomainError("UNAUTHENTICATED", "Invalid Telegram session", { reason });
  if (!raw || raw.length > 10_000) throw unauthenticated("missing");
  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) throw unauthenticated("hash_missing");

  const expected = Buffer.from(computeInitDataHash(buildDataCheckString(params), botToken), "hex");
  const given = Buffer.from(hash, "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw unauthenticated("hash_mismatch");

  const authDateSec = Number(params.get("auth_date"));
  if (!Number.isInteger(authDateSec) || authDateSec <= 0) throw unauthenticated("auth_date_invalid");
  const authDate = new Date(authDateSec * 1000);
  const now = opts.now ?? new Date();
  const maxAge = opts.maxAgeSeconds ?? DEFAULT_INIT_DATA_MAX_AGE_SECONDS;
  if (now.getTime() - authDate.getTime() > maxAge * 1000) throw unauthenticated("expired");
  if (authDate.getTime() - now.getTime() > 5 * 60 * 1000) throw unauthenticated("auth_date_in_future");

  let userJson: unknown;
  try {
    userJson = JSON.parse(params.get("user") ?? "");
  } catch {
    throw unauthenticated("user_missing");
  }
  const user = telegramUser.safeParse(userJson);
  if (!user.success || user.data.is_bot) throw unauthenticated("user_invalid");
  return {
    user: user.data,
    authDate,
    queryId: params.get("query_id") ?? undefined,
    startParam: params.get("start_param") ?? undefined,
  };
}
