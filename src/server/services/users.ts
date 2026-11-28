import type { Queryable } from "../db/types";

export interface TelegramProfile {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface UserRef {
  id: string;
  /** Kept as a string: Telegram ids can exceed 32 bits and the driver returns bigint as text. */
  telegramId: string;
  isNew: boolean;
}

/** Creates or refreshes the user behind a Telegram account. Any interaction proves the bot is not blocked. */
export async function upsertTelegramUser(db: Queryable, profile: TelegramProfile): Promise<UserRef> {
  const [row] = await db.query<{ id: string; telegram_id: string; is_new: boolean }>(
    `INSERT INTO users (telegram_id, telegram_username, first_name, last_name, language_code, last_seen_at)
     VALUES ($1::bigint, $2, $3, $4, $5, now())
     ON CONFLICT (telegram_id) DO UPDATE
       SET telegram_username = EXCLUDED.telegram_username,
           first_name = EXCLUDED.first_name,
           last_name = EXCLUDED.last_name,
           language_code = EXCLUDED.language_code,
           last_seen_at = now(),
           bot_blocked_at = NULL
     RETURNING id, telegram_id::text AS telegram_id, (xmax = 0) AS is_new`,
    [profile.id, profile.username ?? null, profile.first_name ?? null, profile.last_name ?? null, profile.language_code ?? null],
  );
  return { id: row!.id, telegramId: row!.telegram_id, isNew: row!.is_new };
}

/** Records that a user blocked (true) or unblocked (false) the bot. Unknown users are ignored. */
export async function setBotBlocked(db: Queryable, telegramId: number, blocked: boolean): Promise<void> {
  await db.query(
    `UPDATE users SET bot_blocked_at = CASE WHEN $2::boolean THEN now() ELSE NULL END WHERE telegram_id = $1::bigint`,
    [telegramId, blocked],
  );
}
