import type { Queryable } from "../db/types";

export interface ClientNotification {
  recipientUserId: string;
  /** For example "rental.reserved": the message template is "notify.rental.reserved". */
  eventType: string;
  /** Same key = same message. Repeating an event (a retry, a double click) can never send it twice. */
  dedupeKey: string;
  rentalId?: string | null;
  /** Template values. Amounts as `xxxMinor` integers, dates as `xxxDate` "YYYY-MM-DD" strings. */
  payload?: Record<string, unknown>;
  sendAfter?: Date;
}

/**
 * Writes one outbox row for a Telegram message to a client. Call it with the transaction handle of the change that
 * causes the message, so the change and its notification are committed together or not at all.
 * Returns the new id, or null when a row with this dedupe key already exists.
 */
export async function enqueueClientNotification(db: Queryable, n: ClientNotification): Promise<string | null> {
  const [row] = await db.query<{ id: string }>(
    `INSERT INTO notifications (channel, event_type, rental_id, recipient_user_id, payload, dedupe_key, send_after)
     VALUES ('TELEGRAM_CLIENT', $1, $2::uuid, $3::uuid, $4::text::jsonb, $5, COALESCE($6::timestamptz, now()))
     ON CONFLICT (channel, dedupe_key) DO NOTHING
     RETURNING id`,
    [n.eventType, n.rentalId ?? null, n.recipientUserId, JSON.stringify(n.payload ?? {}), n.dedupeKey, n.sendAfter?.toISOString() ?? null],
  );
  return row?.id ?? null;
}
