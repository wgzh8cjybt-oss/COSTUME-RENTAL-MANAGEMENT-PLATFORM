import { beforeEach, describe, expect, it } from "../helpers/test-api";
import { resetDb, testDb } from "../helpers/db";
import { createCustomer } from "../helpers/fixtures";
import { TelegramApiError } from "../../src/server/telegram/bot-api";
import { formatUah } from "../../src/server/telegram/format";
import { enqueueClientNotification } from "../../src/server/services/notifications";
import { processDueNotifications, runNotificationWorker } from "../../src/server/services/notification-worker";
import { setSetting } from "../../src/server/services/settings";

const db = testDb();
const quiet = { info() {}, warn() {}, error() {} };

function fakeTelegram(behaviour: (call: number, chatId: number) => void = () => {}) {
  const sent: { chatId: number; text: string; extra: any }[] = [];
  let calls = 0;
  return {
    sent,
    get calls() {
      return calls;
    },
    api: {
      sendMessage: async (chatId: number | string, text: string, extra: any = {}) => {
        calls++;
        behaviour(calls, Number(chatId));
        sent.push({ chatId: Number(chatId), text, extra });
        return {} as any;
      },
    },
  };
}

let seq = 0;
async function enqueue(
  userId: string,
  over: { eventType?: string; payload?: Record<string, unknown>; sendAfter?: Date; dedupeKey?: string } = {},
) {
  const n = ++seq;
  const id = await enqueueClientNotification(db, {
    recipientUserId: userId,
    eventType: over.eventType ?? "rental.cancelled",
    dedupeKey: over.dedupeKey ?? `test:${n}`,
    payload: over.payload ?? { number: `R-2026-${String(n).padStart(6, "0")}`, reason: "Тест" },
    ...(over.sendAfter ? { sendAfter: over.sendAfter } : {}),
  });
  return id!;
}

const state = async (id: string) =>
  (
    await db.query<{ status: string; attempts: number; last_error: string | null; sent: boolean; later: boolean; far: boolean }>(
      `SELECT status::text AS status, attempts, last_error, sent_at IS NOT NULL AS sent,
              send_after > now() AS later, send_after > now() + interval '20 seconds' AS far
         FROM notifications WHERE id = $1::uuid`,
      [id],
    )
  )[0]!;

async function waitFor(check: () => Promise<boolean>, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met in time");
}

describe("client notification worker", () => {
  beforeEach(resetDb);

  it("sends a due notification as a Ukrainian message and marks it SENT", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const id = await enqueue(me.userId, {
      eventType: "rental.reserved",
      payload: {
        number: "R-2026-000001",
        pickupDate: "2026-12-20",
        returnDate: "2026-12-22",
        items: [{ name: "Динозавр", size: "L", quantity: 1 }],
        rentTotalMinor: 160000,
        depositMinor: 200000,
        paymentStatus: "UNPAID",
      },
    });
    const telegram = fakeTelegram();
    const result = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(result).toEqual({ sent: 1, skipped: 0, retried: 0, failed: 0, paused: false });
    expect(telegram.sent[0]!.chatId).toBe(777);
    expect(telegram.sent[0]!.extra.parse_mode).toBe("HTML");
    const text = telegram.sent[0]!.text;
    expect(text).toContain("Бронь R-2026-000001 підтверджено");
    expect(text).toContain("20.12.2026 – 22.12.2026");
    expect(text).toContain("• Динозавр (L) × 1");
    expect(text).toContain(formatUah(160000));
    expect(text).toContain("Статус оплати: Не оплачено");
    expect(await state(id)).toMatchObject({ status: "SENT", attempts: 1, sent: true });
  });

  it("does not send before send_after", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const id = await enqueue(me.userId, { sendAfter: new Date(Date.now() + 3_600_000) });
    const telegram = fakeTelegram();
    const result = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(result.sent).toBe(0);
    expect(telegram.calls).toBe(0);
    expect(await state(id)).toMatchObject({ status: "PENDING", attempts: 0 });
  });

  it("the same dedupe key is stored once", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const first = await enqueue(me.userId, { dedupeKey: "rental:1:reserved" });
    const second = await enqueueClientNotification(db, {
      recipientUserId: me.userId,
      eventType: "rental.cancelled",
      dedupeKey: "rental:1:reserved",
    });
    expect(first).toBeTruthy();
    expect(second).toBeNull();
    const [count] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM notifications");
    expect(count!.n).toBe(1);
  });

  it("parallel workers never send the same notification twice and never lose one", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    for (let i = 0; i < 6; i++) await enqueue(me.userId);
    const telegram = fakeTelegram();
    for (let round = 0; round < 5; round++) {
      await Promise.all([1, 2, 3].map(() => processDueNotifications({ db, api: telegram.api, logger: quiet, batchSize: 2 })));
    }
    expect(telegram.sent).toHaveLength(6);
    expect(new Set(telegram.sent.map((s) => s.text)).size).toBe(6);
    const [done] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM notifications WHERE status = 'SENT' AND attempts = 1");
    expect(done!.n).toBe(6);
  });

  it("403: marks the user as blocked, skips the notification, and later ones never reach Telegram", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const first = await enqueue(me.userId);
    const telegram = fakeTelegram(() => {
      throw new TelegramApiError("sendMessage", 403, "Forbidden: bot was blocked by the user");
    });
    const r1 = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(r1.skipped).toBe(1);
    expect((await state(first)).status).toBe("SKIPPED");
    const [user] = await db.query<{ blocked: boolean }>("SELECT bot_blocked_at IS NOT NULL AS blocked FROM users WHERE telegram_id = 777");
    expect(user!.blocked).toBe(true);

    const second = await enqueue(me.userId);
    const r2 = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(r2.skipped).toBe(1);
    expect(telegram.calls).toBe(1);
    expect((await state(second)).last_error).toContain("blocked");
  });

  it("429: waits for retry_after, does not use up an attempt, and hands back the rest of the batch", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const ids = [await enqueue(me.userId), await enqueue(me.userId), await enqueue(me.userId)];
    const telegram = fakeTelegram(() => {
      throw new TelegramApiError("sendMessage", 429, "Too Many Requests: retry after 30", 30);
    });
    const result = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(result).toMatchObject({ sent: 0, paused: true });
    expect(telegram.calls).toBe(1);
    for (const id of ids) expect(await state(id)).toMatchObject({ status: "PENDING", attempts: 0, far: true });
  });

  it("401: keeps notifications for later so a rotated bot token does not lose messages", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const id = await enqueue(me.userId);
    const telegram = fakeTelegram(() => {
      throw new TelegramApiError("sendMessage", 401, "Unauthorized");
    });
    const result = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(result.paused).toBe(true);
    expect(await state(id)).toMatchObject({ status: "PENDING", attempts: 0, far: true });
  });

  it("a server error is retried with a delay and becomes FAILED when the attempts run out", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const id = await enqueue(me.userId);
    const telegram = fakeTelegram(() => {
      throw new TelegramApiError("sendMessage", 502, "Bad Gateway");
    });
    const options = { db, api: telegram.api, logger: quiet, maxAttempts: 2 };
    const r1 = await processDueNotifications(options);
    expect(r1.retried).toBe(1);
    expect(await state(id)).toMatchObject({ status: "PENDING", attempts: 1, far: true });
    expect((await state(id)).last_error).toContain("502");

    expect((await processDueNotifications(options)).sent).toBe(0); // not due yet
    await db.query("UPDATE notifications SET send_after = now()");
    const r2 = await processDueNotifications(options);
    expect(r2.failed).toBe(1);
    expect(await state(id)).toMatchObject({ status: "FAILED", attempts: 2 });
  });

  it("a network error without an HTTP code is retried too", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const id = await enqueue(me.userId);
    const telegram = fakeTelegram(() => {
      throw new TelegramApiError("sendMessage", undefined, "network error: connection reset");
    });
    const result = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(result.retried).toBe(1);
    expect((await state(id)).status).toBe("PENDING");
  });

  it("400 fails at once: a bad request does not get better by repeating it", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const id = await enqueue(me.userId);
    const telegram = fakeTelegram(() => {
      throw new TelegramApiError("sendMessage", 400, "Bad Request: can't parse entities");
    });
    const result = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(result.failed).toBe(1);
    expect(await state(id)).toMatchObject({ status: "FAILED", attempts: 1 });
  });

  it("an unknown event type fails with a clear reason and never calls Telegram", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const id = await enqueue(me.userId, { eventType: "something.unknown" });
    const telegram = fakeTelegram();
    await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(telegram.calls).toBe(0);
    const s = await state(id);
    expect(s.status).toBe("FAILED");
    expect(s.last_error).toContain("no message template");
  });

  it("a user without a Telegram id is skipped", async () => {
    const [user] = await db.query<{ id: string }>("INSERT INTO users (first_name) VALUES ('NoTelegram') RETURNING id");
    const id = await enqueue(user!.id);
    const telegram = fakeTelegram();
    const result = await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(result.skipped).toBe(1);
    expect(telegram.calls).toBe(0);
    expect((await state(id)).last_error).toContain("no Telegram id");
  });

  it("uses the admin's template override and escapes values", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    await setSetting(db, "client_messages", { "notify.rental.cancelled": "Замовлення {{number}} скасовано. Причина: {{reason}}" });
    await enqueue(me.userId, { payload: { number: "R-2026-000009", reason: "<b>x</b> & Co" } });
    const telegram = fakeTelegram();
    await processDueNotifications({ db, api: telegram.api, logger: quiet });
    expect(telegram.sent[0]!.text).toBe("Замовлення R-2026-000009 скасовано. Причина: &lt;b&gt;x&lt;/b&gt; &amp; Co");
  });

  it("leaves a row leased by a live worker alone and takes it again when the lease has expired", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const id = await enqueue(me.userId);
    await db.query("UPDATE notifications SET locked_until = now() + interval '1 minute'");
    const telegram = fakeTelegram();
    expect((await processDueNotifications({ db, api: telegram.api, logger: quiet })).sent).toBe(0);
    await db.query("UPDATE notifications SET locked_until = now() - interval '1 second'");
    expect((await processDueNotifications({ db, api: telegram.api, logger: quiet })).sent).toBe(1);
    expect((await state(id)).status).toBe("SENT");
  });

  it("the worker loop sends new notifications and stops when aborted", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    const telegram = fakeTelegram();
    const abort = new AbortController();
    const worker = runNotificationWorker({ db, api: telegram.api, logger: quiet, signal: abort.signal, idleMs: 20 });
    const id = await enqueue(me.userId);
    await waitFor(async () => (await state(id)).status === "SENT");
    abort.abort();
    await worker;
    expect(telegram.sent).toHaveLength(1);
  });
});
