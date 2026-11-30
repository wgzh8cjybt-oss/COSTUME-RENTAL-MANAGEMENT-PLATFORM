import type { NotificationChannel } from "@/generated/prisma/enums";
import { renderAdminNotification } from "@/bots/admin/render";
import { renderClientNotification } from "@/bots/client/render";
import { getPrisma } from "@/server/db/client";
import { TelegramApiError, type ReplyMarkup, type TelegramBotApi } from "@/server/integrations/telegram/bot-api";

/**
 * Delivers queued notifications through a bot (SPEC §19, §15).
 * - Rows are claimed with FOR UPDATE SKIP LOCKED (several workers are safe).
 * - Rate limit (429) → retry after Telegram's retry_after; network / 5xx → backoff;
 *   blocked / never started → FAILED without retries.
 * - A SENDING row left by a crashed worker is reclaimed after 10 minutes (at-least-once;
 *   the dedupe key already guarantees one notification per event).
 * - Transactional notifications go first; broadcast rows (stage 6C) only when none are waiting.
 */
export const MAX_SEND_ATTEMPTS = 6;
const BACKOFF_MINUTES = [1, 5, 15, 30, 60];
const STALE_LOCK_MINUTES = 10;

type Rendered = { chatId: bigint; text: string; replyMarkup?: ReplyMarkup } | { skip: string; cancel?: boolean };

async function sendQueued(
  channel: NotificationChannel,
  api: TelegramBotApi,
  render: (id: string) => Promise<Rendered>,
  opts: { now?: Date; limit?: number },
) {
  const db = getPrisma();
  const now = opts.now ?? new Date();
  const stale = new Date(now.getTime() - STALE_LOCK_MINUTES * 60_000);
  const claimed = await db.$queryRaw<Array<{ id: string; attempts: number }>>`
    UPDATE "Notification" n SET status = 'SENDING', "lockedAt" = ${now}, attempts = n.attempts + 1
    WHERE n.id IN (
      SELECT id FROM "Notification"
      WHERE channel = ${channel}::"NotificationChannel"
        AND ((status = 'PENDING' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now}))
          OR (status = 'SENDING' AND "lockedAt" < ${stale}))
      ORDER BY ("broadcastId" IS NOT NULL), "createdAt"
      LIMIT ${opts.limit ?? 25}
      FOR UPDATE SKIP LOCKED)
    RETURNING n.id::text AS id, n.attempts`;

  const result = { sent: 0, failed: 0, retried: 0 };
  for (const { id, attempts } of claimed) {
    const close = async (status: "FAILED" | "CANCELLED", reason: string) => {
      await db.notification.update({ where: { id }, data: { status, lastError: reason.slice(0, 1000), lockedAt: null } });
      result.failed++;
    };
    try {
      const message = await render(id);
      if ("skip" in message) {
        await close(message.cancel ? "CANCELLED" : "FAILED", message.skip);
        continue;
      }
      await api.sendMessage(message.chatId, message.text, message.replyMarkup ? { reply_markup: message.replyMarkup } : {});
      await db.notification.update({ where: { id }, data: { status: "SENT", sentAt: now, lockedAt: null, lastError: null } });
      result.sent++;
    } catch (error) {
      if (error instanceof TelegramApiError && error.isPermanent) {
        await close("FAILED", `telegram ${error.errorCode}: ${error.description}`);
        const n = await db.notification.findUniqueOrThrow({ where: { id }, select: { customerId: true } });
        if (n.customerId) await db.customer.update({ where: { id: n.customerId }, data: { botBlockedAt: now } });
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (attempts >= MAX_SEND_ATTEMPTS) {
        await close("FAILED", message);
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

/** Customer notifications through the client bot. */
export function sendClientNotifications(api: TelegramBotApi, opts: { now?: Date; limit?: number } = {}) {
  const db = getPrisma();
  return sendQueued("TELEGRAM_CLIENT_BOT", api, async (id) => {
    const n = await db.notification.findUniqueOrThrow({ where: { id }, include: { customer: true } });
    if (!n.customer?.telegramId) return { skip: "customer has no Telegram id" };
    // Consent is checked again at delivery time: an «unsubscribe» after queueing still counts.
    if (n.broadcastId && (!n.customer.marketingConsent || n.customer.anonymizedAt)) {
      return { skip: "unsubscribed before delivery", cancel: true };
    }
    const message = await renderClientNotification(db, {
      templateKey: n.templateKey, payload: n.payload, bookingId: n.bookingId, locale: n.customer.locale, broadcastId: n.broadcastId,
    });
    if (!message) return { skip: `no client template for ${n.templateKey}` };
    return { chatId: n.customer.telegramId, ...message };
  }, opts);
}

/** Staff notifications through the admin bot. Staff who have not logged in yet are skipped. */
export function sendAdminNotifications(api: TelegramBotApi, opts: { now?: Date; limit?: number } = {}) {
  const db = getPrisma();
  return sendQueued("TELEGRAM_ADMIN_BOT", api, async (id) => {
    const n = await db.notification.findUniqueOrThrow({ where: { id }, include: { staffUser: true } });
    if (!n.staffUser?.isActive || !n.staffUser.telegramId) return { skip: "staff account not linked to Telegram", cancel: true };
    const message = await renderAdminNotification(db, n);
    if (!message) return { skip: `no admin template for ${n.templateKey}` };
    return { chatId: n.staffUser.telegramId, ...message };
  }, opts);
}
