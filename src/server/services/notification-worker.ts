import type { Db } from "../db/types";
import { TelegramApiError, type TelegramApi } from "../telegram/bot-api";
import { consoleLogger, type Logger } from "../telegram/dispatch";
import { buildNotificationVars } from "../telegram/messages.uk";
import { loadClientTemplates, renderText } from "../telegram/templates";
import { sleep } from "../util/sleep";
import { setBotBlocked } from "./users";

/** After this many failed attempts a notification becomes FAILED and waits for an admin to look at it. */
export const MAX_NOTIFICATION_ATTEMPTS = 5;
const LEASE_SECONDS = 120;

export interface WorkerOptions {
  db: Db;
  api: Pick<TelegramApi, "sendMessage">;
  logger?: Logger;
  batchSize?: number;
  maxAttempts?: number;
  leaseSeconds?: number;
}

export interface BatchResult {
  sent: number;
  skipped: number;
  retried: number;
  failed: number;
  /** Telegram asked us to slow down (429) or rejected the token (401): the rest of the batch was handed back. */
  paused: boolean;
}

type Claimed = {
  id: string;
  event_type: string;
  payload: Record<string, unknown> | null;
  attempts: number;
  telegram_id: string | null;
  blocked: boolean;
};

// One statement: pick due rows (SKIP LOCKED, so parallel workers never take the same row), lease them and count the
// attempt. A worker that dies keeps a row locked only until the lease runs out; then it is picked up again.
const CLAIM_SQL = `
  WITH due AS (
    SELECT id FROM notifications
     WHERE channel = 'TELEGRAM_CLIENT' AND status = 'PENDING' AND send_after <= now()
       AND (locked_until IS NULL OR locked_until < now())
     ORDER BY send_after, created_at
     LIMIT $1
     FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE notifications n
       SET locked_until = now() + make_interval(secs => $2::int), attempts = n.attempts + 1
      FROM due
     WHERE n.id = due.id
    RETURNING n.id, n.event_type, n.recipient_user_id, n.payload, n.attempts
  )
  SELECT c.id, c.event_type, c.payload, c.attempts, u.telegram_id::text AS telegram_id,
         (u.bot_blocked_at IS NOT NULL) AS blocked
    FROM claimed c
    JOIN users u ON u.id = c.recipient_user_id`;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);
const backoffSeconds = (attempt: number) => Math.min(30 * 2 ** Math.max(attempt - 1, 0), 3600);

function finish(db: Db, id: string, status: "SENT" | "SKIPPED" | "FAILED", error: string | null) {
  return db.query(
    `UPDATE notifications
        SET status = $2::notification_status, last_error = $3, locked_until = NULL,
            sent_at = CASE WHEN $2::notification_status = 'SENT' THEN now() ELSE sent_at END
      WHERE id = $1::uuid`,
    [id, status, error],
  );
}

/** Keeps the notification PENDING and tries again later; the attempt stays counted. */
function retryLater(db: Db, id: string, error: string, delaySeconds: number) {
  return db.query(
    `UPDATE notifications SET locked_until = NULL, last_error = $2, send_after = now() + make_interval(secs => $3::int)
      WHERE id = $1::uuid`,
    [id, error, delaySeconds],
  );
}

/** Hands a row back without counting the attempt: it was not Telegram's verdict on this message. */
function defer(db: Db, id: string, delaySeconds: number) {
  return db.query(
    `UPDATE notifications
        SET locked_until = NULL, attempts = GREATEST(attempts - 1, 0), send_after = now() + make_interval(secs => $2::int)
      WHERE id = $1::uuid`,
    [id, delaySeconds],
  );
}

/**
 * Sends one batch of due client notifications from the outbox. Delivery is at-least-once: if the process dies after
 * Telegram accepted a message but before the row is marked SENT, that message is sent again after the lease expires.
 * Message texts and chat ids are never logged.
 */
export async function processDueNotifications(options: WorkerOptions): Promise<BatchResult> {
  const { db, api } = options;
  const logger = options.logger ?? consoleLogger;
  const maxAttempts = options.maxAttempts ?? MAX_NOTIFICATION_ATTEMPTS;
  const result: BatchResult = { sent: 0, skipped: 0, retried: 0, failed: 0, paused: false };

  const rows = await db.query<Claimed>(CLAIM_SQL, [options.batchSize ?? 20, options.leaseSeconds ?? LEASE_SECONDS]);
  if (rows.length === 0) return result;
  const templates = await loadClientTemplates(db);
  let pauseSeconds = 0;

  for (const row of rows) {
    if (pauseSeconds > 0) {
      await defer(db, row.id, pauseSeconds);
      continue;
    }
    if (row.blocked || row.telegram_id === null) {
      await finish(db, row.id, "SKIPPED", row.blocked ? "recipient blocked the bot" : "recipient has no Telegram id");
      result.skipped++;
      continue;
    }
    const text = renderText(templates, `notify.${row.event_type}`, buildNotificationVars(row.payload ?? {}));
    if (text === null) {
      await finish(db, row.id, "FAILED", `no message template for event type "${row.event_type}"`);
      result.failed++;
      continue;
    }

    try {
      await api.sendMessage(Number(row.telegram_id), text, { parse_mode: "HTML" });
      await finish(db, row.id, "SENT", null);
      result.sent++;
      continue;
    } catch (err) {
      const apiError = err instanceof TelegramApiError ? err : null;
      if (apiError?.isBlockedByUser) {
        await setBotBlocked(db, Number(row.telegram_id), true);
        await finish(db, row.id, "SKIPPED", "recipient blocked the bot");
        result.skipped++;
      } else if (apiError?.isRateLimited) {
        pauseSeconds = Math.max(apiError.retryAfterSeconds ?? 1, 1) + 1;
        await defer(db, row.id, pauseSeconds);
        result.paused = true;
      } else if (apiError?.errorCode === 401) {
        logger.error("Telegram rejected the bot token (401): check CLIENT_BOT_TOKEN. Notifications are kept for later.");
        pauseSeconds = 60;
        await defer(db, row.id, pauseSeconds);
        result.paused = true;
      } else if (apiError?.errorCode === 400 || row.attempts >= maxAttempts) {
        // A bad request does not get better by repeating it; out of attempts means an admin has to look.
        await finish(db, row.id, "FAILED", errorText(err));
        result.failed++;
      } else {
        await retryLater(db, row.id, errorText(err), backoffSeconds(row.attempts));
        result.retried++;
      }
      logger.warn("notification not delivered", { notificationId: row.id, attempt: row.attempts, error: errorText(err) });
    }
  }
  return result;
}

/** Runs batches until `signal` is aborted: straight on while there is work, otherwise a short pause. */
export async function runNotificationWorker(options: WorkerOptions & { signal: AbortSignal; idleMs?: number }): Promise<void> {
  const logger = options.logger ?? consoleLogger;
  while (!options.signal.aborted) {
    let busy = false;
    try {
      const r = await processDueNotifications(options);
      busy = !r.paused && r.sent + r.skipped + r.retried + r.failed > 0;
      if (r.sent + r.skipped + r.retried + r.failed > 0) logger.info("notifications processed", { ...r });
    } catch (err) {
      logger.error("notification worker error", { error: errorText(err) });
    }
    if (!busy) await sleep(options.idleMs ?? 2000, options.signal);
  }
}
