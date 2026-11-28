import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Validates the `initData` string a Telegram Mini App passes to our backend, as described in the Telegram docs
 * ("Validating data received via the Mini App"). The frontend can send any user id it likes; only a valid HMAC made
 * with the bot token proves the data came from Telegram. Never trust a user id that did not pass this check.
 */
export interface InitDataUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface ValidatedInitData {
  user: InitDataUser;
  authDate: Date;
  queryId?: string;
  startParam?: string;
}

export type InitDataErrorCode = "MISSING_HASH" | "BAD_HASH" | "EXPIRED" | "FROM_FUTURE" | "MISSING_USER" | "BAD_USER";

export class InitDataError extends Error {
  constructor(readonly code: InitDataErrorCode, message: string) {
    super(message);
    this.name = "InitDataError";
  }
}

export interface ValidateOptions {
  /** Reject data older than this. Required: there is no safe universal default. */
  maxAgeSeconds: number;
  now?: Date;
  /** Tolerated clock difference for an auth_date slightly in the future. */
  maxFutureSkewSeconds?: number;
}

export function validateInitData(initData: string, botToken: string, options: ValidateOptions): ValidatedInitData {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) {
    throw new InitDataError("MISSING_HASH", "initData has no valid hash field");
  }
  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secretKey).update(dataCheckString).digest();
  const given = Buffer.from(hash, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new InitDataError("BAD_HASH", "initData signature does not match");
  }

  const authSeconds = Number(params.get("auth_date"));
  if (!Number.isInteger(authSeconds) || authSeconds <= 0) {
    throw new InitDataError("BAD_HASH", "initData has no valid auth_date");
  }
  const nowMs = (options.now ?? new Date()).getTime();
  const ageSeconds = Math.floor(nowMs / 1000) - authSeconds;
  if (ageSeconds > options.maxAgeSeconds) throw new InitDataError("EXPIRED", "initData is too old");
  if (ageSeconds < -(options.maxFutureSkewSeconds ?? 300)) throw new InitDataError("FROM_FUTURE", "initData is dated in the future");

  const rawUser = params.get("user");
  if (!rawUser) throw new InitDataError("MISSING_USER", "initData has no user");
  let user: InitDataUser;
  try {
    user = JSON.parse(rawUser) as InitDataUser;
  } catch {
    throw new InitDataError("BAD_USER", "initData user is not valid JSON");
  }
  if (!Number.isSafeInteger(user.id) || typeof user.first_name !== "string") {
    throw new InitDataError("BAD_USER", "initData user is malformed");
  }

  return {
    user,
    authDate: new Date(authSeconds * 1000),
    queryId: params.get("query_id") ?? undefined,
    startParam: params.get("start_param") ?? undefined,
  };
}
