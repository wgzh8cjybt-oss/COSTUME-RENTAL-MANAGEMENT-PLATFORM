import { renderClientNotification } from "@/bots/client/render";
import { getPrisma } from "@/server/db/client";
import { TelegramApiError, type TelegramBotApi } from "@/server/integrations/telegram/bot-api";

/**
 * Delivers queued customer notifications through the client bot (SPEC §19).
 * - Rows are claimed with FOR UPDATE SKIP LOCKED (several workers are safe).
 * - Rate limit (429) → retry after Telegram's retry_after; network / 5xx → backoff;
 *   blocked / never started → FAILED and the customer is marked (no endless retries).
 * - A SENDING row left by a crashed worker is reclaimed after 10 minutes (at-least-once;
 *   the dedupe key already guarantees one notification per event).
 */
export const MAX_SEND_ATTEMPTS = 6;
const BACKOFF_MINUTES = [1, 5, 15, 30, 60];
const STALE_LOCK_MINUTES = 10;

export async function sendClientNotifications(api: TelegramBotApi, opts: { now?: Date; limit?: number } = {}) {
  const db = getPrisma();
  const now = opts.now ?? new Date();
  const stale = new Date(now.getTime() - STALE_LOCK_MINUTES * 60_000);
  const claimed = await db.$queryRaw<Array<{ id: string; attempts: number }>>`
    UPDATE "Notification" n SET status = 'SENDING', "lockedAt" = ${now}, attempts = n.attempts + 1
    WHERE n.id IN (
      SELECT id FROM "Notification"
      WHERE channel = 'TELEGRAM_CLIENT_BOT'
        AND ((status = 'PENDING' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now}))
          OR (status = 'SENDING' AND "lockedAt" < ${stale}))
      ORDER BY "createdAt"
      LIMIT ${opts.limit ?? 25}
      FOR UPDATE SKIP LOCKED)
    RETURNING n.id::text AS id, n.attempts`;

  const result = { sent: 0, failed: 0, retried: 0 };
  for (const { id, attempts } of claimed) {
    const n = await db.notification.findUniqueOrThrow({ where: { id }, include: { customer: true } });
    const fail = async (reason: string) => {
      await db.notification.update({ where: { id }, data: { status: "FAILED", lastError: reason, lockedAt: null } });
      result.failed++;
    };
    if (!n.customer?.telegramId) {
      await fail("customer has no Telegram id");
      continue;
    }
    try {
      const message = await renderClientNotification(db, {
        templateKey: n.templateKey, payload: n.payload, bookingId: n.bookingId, locale: n.customer.locale,
      });
      if (!message) {
        await fail(`no client template for ${n.templateKey}`);
        continue;
      }
      await api.sendMessage(n.customer.telegramId, message.text, message.replyMarkup ? { reply_markup: message.replyMarkup } : {});
      await db.notification.update({ where: { id }, data: { status: "SENT", sentAt: now, lockedAt: null, lastError: null } });
      result.sent++;
    } catch (error) {
      if (error instanceof TelegramApiError && error.isPermanent) {
        await fail(`telegram ${error.errorCode}: ${error.description}`);
        await db.customer.update({ where: { id: n.customer.id }, data: { botBlockedAt: now } });
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (attempts >= MAX_SEND_ATTEMPTS) {
        await fail(message);
        continue;
      }
      const delayMs =
        error instanceof TelegramApiError && error.retryAfterSeconds
          ? error.retryAfterSeconds * 1000
          : (BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)] ?? 60) * 60_000;
      await db.notification.update({
        where: { id },
        data: { status: "PENDING", lastError: message.slice(0, 1000), lockedAt: null, nextAttemptAt: new Date(now.getTime() + delayMs) },
      });
      result.retried++;
    }
  }
  return result;
}
