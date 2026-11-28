import type { Queryable } from "../db/types";

export type BotName = "client" | "admin";

/** After this many attempts an update is dropped, so a poison update cannot be redelivered forever. */
export const MAX_UPDATE_ATTEMPTS = 5;

/**
 * Atomically claims a Telegram update for processing. Returns false when the update is a duplicate, is being
 * processed right now, or has used up its attempts. A FAILED update, or one whose 2-minute lease expired
 * (the process died), can be claimed again.
 */
export async function claimUpdate(db: Queryable, bot: BotName, updateId: number): Promise<boolean> {
  const rows = await db.query(
    `INSERT INTO telegram_updates (bot, update_id, locked_until)
     VALUES ($1, $2::bigint, now() + interval '2 minutes')
     ON CONFLICT (bot, update_id) DO UPDATE
       SET status = 'PROCESSING',
           attempts = telegram_updates.attempts + 1,
           locked_until = now() + interval '2 minutes',
           last_error = NULL
       WHERE telegram_updates.attempts < $3
         AND (telegram_updates.status = 'FAILED'
              OR (telegram_updates.status = 'PROCESSING' AND telegram_updates.locked_until < now()))
     RETURNING attempts`,
    [bot, updateId, MAX_UPDATE_ATTEMPTS],
  );
  return rows.length > 0;
}

/** Marks the update DONE, or FAILED when an error message is given (kept short, it may echo user input). */
export async function finishUpdate(db: Queryable, bot: BotName, updateId: number, error?: string): Promise<void> {
  await db.query(
    `UPDATE telegram_updates
        SET status = $3::telegram_update_status, last_error = $4, finished_at = now(), locked_until = now()
      WHERE bot = $1 AND update_id = $2::bigint`,
    [bot, updateId, error === undefined ? "DONE" : "FAILED", error === undefined ? null : error.slice(0, 300)],
  );
}

/**
 * For long polling, which has exactly one consumer: at start-up every claim still marked PROCESSING belongs to a
 * process that died, so free those updates for the next claim. Do not call it while other consumers may be running.
 */
export async function releaseStaleClaims(db: Queryable, bot: BotName): Promise<number> {
  const rows = await db.query(
    `UPDATE telegram_updates SET locked_until = now() - interval '1 second'
      WHERE bot = $1 AND status = 'PROCESSING'
      RETURNING update_id`,
    [bot],
  );
  return rows.length;
}
