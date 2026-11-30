import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOT_TEXTS, NOTIFICATION_TEXTS } from "@/bots/client/messages";
import { processClientUpdate } from "@/bots/client/handler";
import { TelegramBotApi, webhookSecret, type TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import { sendClientNotifications, MAX_SEND_ATTEMPTS } from "@/server/jobs/notification-sender";
import { Template } from "@/server/services/notifications";
import { enqueueReturnReminders, transitionBooking } from "@/server/services/booking";
import { setText } from "@/server/services/texts";
import { settingsSchema, updateSettings } from "@/server/services/settings";
import * as webhook from "@/app/api/telegram/client/route";
import { NOW, book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, pickupBooking, resetDb } from "./helpers";

type Call = { method: string; body: Record<string, unknown> };

/** Test double of api.telegram.org (records calls, returns scripted responses). */
function fakeTelegram(respond: (call: Call) => unknown = () => ({ ok: true, result: { message_id: 1 } })) {
  const calls: Call[] = [];
  const api = new TelegramBotApi("123456:TEST-token-abcdef", async (url, init) => {
    const call = { method: url.split("/").pop()!, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    calls.push(call);
    const r = respond(call);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r), { status: 200, headers: { "content-type": "application/json" } });
  });
  return { api, calls, messages: () => calls.filter((c) => c.method === "sendMessage") };
}

let updateId = 1;
const user = (over: Record<string, unknown> = {}) => ({ id: 900100200, first_name: "Олег", language_code: "uk", ...over });
const textUpdate = (text: string, over: Partial<NonNullable<TelegramUpdate["message"]>> = {}, from = user()): TelegramUpdate => ({
  update_id: updateId++,
  message: { message_id: updateId, from, chat: { id: from.id as number, type: "private" }, text, ...over },
});

const ENV_KEYS = ["APP_BASE_URL", "TELEGRAM_CLIENT_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("client bot texts", () => {
  it("every customer notification and bot text exists in uk and ru", () => {
    // Broadcast text is written by the owner (stage 6C), so it has no default template.
    const clientTemplates = Object.values(Template).filter((t) => !t.startsWith("admin.") && t !== Template.BROADCAST);
    for (const t of clientTemplates) {
      expect(NOTIFICATION_TEXTS, t).toHaveProperty(t);
      const texts = NOTIFICATION_TEXTS[t as keyof typeof NOTIFICATION_TEXTS];
      expect(texts.uk.length).toBeGreaterThan(10);
      expect(texts.ru.length).toBeGreaterThan(10);
    }
    for (const [k, v] of Object.entries(BOT_TEXTS)) expect(v.uk && v.ru, k).toBeTruthy();
  });
  it("reminder hours accept only 24 / 12 / 8 / 4 / 2", () => {
    expect(settingsSchema.parse({ notifications: { returnReminderHours: [2, 4, 24, 24] } }).notifications.returnReminderHours).toEqual([24, 4, 2]);
    expect(settingsSchema.safeParse({ notifications: { returnReminderHours: [6] } }).success).toBe(false);
  });
});

describe("client bot updates (stage 6A)", () => {
  beforeEach(resetDb);

  it("/start greets with the brand; catalog buttons only with an https Mini App URL", async () => {
    const tg = fakeTelegram();
    delete process.env.APP_BASE_URL;
    await processClientUpdate(textUpdate("/start"), tg.api);
    let msg = tg.messages()[0]!.body;
    expect(String(msg.text)).toContain("Агентство «Святкове сяйво»");
    expect(String(msg.text)).toContain("підключаємо");
    expect(JSON.stringify(msg.reply_markup)).not.toContain("web_app");
    const customer = await db().customer.findUniqueOrThrow({ where: { telegramId: 900100200n } });
    expect(customer.locale).toBe("uk");

    process.env.APP_BASE_URL = "https://miniapp.example.test";
    await processClientUpdate(textUpdate("/start", {}, user({ language_code: "ru", id: 900100201 })), tg.api);
    // /start = greeting only: nothing is asked up front, contacts come at checkout (D-058).
    expect(tg.messages()).toHaveLength(2);
    msg = tg.messages()[1]!.body;
    // D-065: Ukrainian for everyone, also when Telegram is set to Russian.
    expect(String(msg.text)).not.toContain("Здравствуйте");
    expect(String(msg.text)).toContain("Агентство «Святкове сяйво»");
    expect((await db().customer.findUniqueOrThrow({ where: { telegramId: 900100201n } })).locale).toBe("uk");
    expect(JSON.stringify(msg.reply_markup)).toContain("https://miniapp.example.test/");
  });

  it("free text goes to support: stored once, queued for the admin bot, customer gets a confirmation", async () => {
    const owner = await makeOwner();
    void owner;
    const tg = fakeTelegram();
    const update = textUpdate("Чи є костюм динозавра на 31.12?");
    await processClientUpdate(update, tg.api);
    const again = await processClientUpdate(update, tg.api); // duplicate webhook delivery
    expect(again.duplicate).toBe(true);
    expect(await db().supportMessage.count()).toBe(1);
    const staffNote = await db().notification.findFirstOrThrow({ where: { templateKey: "admin.support_message" } });
    expect(staffNote).toMatchObject({ channel: "TELEGRAM_ADMIN_BOT", status: "PENDING" });
    expect(JSON.stringify(staffNote.payload)).toContain("динозавра");
    expect(tg.messages()).toHaveLength(1);
    expect(String(tg.messages()[0]!.body.text)).toContain("Передали");
  });

  it("ignores groups and bots; non-text messages get a polite hint", async () => {
    const tg = fakeTelegram();
    await processClientUpdate({ update_id: updateId++, message: { message_id: 1, from: user(), chat: { id: -100, type: "group" }, text: "hi" } }, tg.api);
    await processClientUpdate(textUpdate("x", {}, user({ is_bot: true })), tg.api);
    expect(tg.calls).toHaveLength(0);
    await processClientUpdate(textUpdate("", { text: undefined, sticker: {} }), tg.api);
    expect(String(tg.messages()[0]!.body.text)).toContain("текстові");
  });

  it("/rentals and the «Мої замовлення» button list the customer's active orders", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const tg = fakeTelegram();
    await processClientUpdate(textUpdate("/rentals"), tg.api);
    expect(String(tg.messages()[0]!.body.text)).toContain("ще немає замовлень"); // rentals and purchases (D-066)
    const customer = await db().customer.findUniqueOrThrow({ where: { telegramId: 900100200n } });
    const { number } = await book({ type: "CUSTOMER", customerId: customer.id }, pickupBooking(variant()));
    await processClientUpdate({
      update_id: updateId++,
      callback_query: { id: "cb1", from: user(), data: "rentals", message: { message_id: 5, chat: { id: 900100200, type: "private" } } },
    }, tg.api);
    expect(tg.calls.some((c) => c.method === "answerCallbackQuery")).toBe(true);
    expect(String(tg.messages().at(-1)!.body.text)).toContain(number);
  });

  it("webhook requires the secret token and is idempotent", async () => {
    const req = (secret: string | null, body: unknown) =>
      new Request("http://localhost/api/telegram/client", {
        method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}) },
      });
    delete process.env.TELEGRAM_CLIENT_BOT_TOKEN;
    expect((await webhook.POST(req("x", {}))).status).toBe(503);
    // Without TELEGRAM_WEBHOOK_SECRET the secret is derived from the bot token.
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    process.env.TELEGRAM_CLIENT_BOT_TOKEN = "123456:TEST-token-abcdef";
    const derived = webhookSecret("123456:TEST-token-abcdef");
    expect(derived).toMatch(/^[0-9a-f]{48}$/);
    expect((await webhook.POST(req(derived, textUpdate("/start")))).status).not.toBe(401);
    process.env.TELEGRAM_WEBHOOK_SECRET = "s3cret-s3cret-s3cret";
    expect((await webhook.POST(req("wrong-secret-value!!", textUpdate("/start")))).status).toBe(401);
    expect((await webhook.POST(req(null, textUpdate("/start")))).status).toBe(401);
    // A real token is set but the outgoing call goes nowhere in tests: the reply fails, the update is still processed once.
    const update = textUpdate("Питання про оренду");
    const original = globalThis.fetch;
    let sends = 0;
    globalThis.fetch = (async () => {
      sends++;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    }) as typeof fetch;
    try {
      expect((await webhook.POST(req("s3cret-s3cret-s3cret", update))).status).toBe(200);
      expect((await webhook.POST(req("s3cret-s3cret-s3cret", update))).status).toBe(200);
    } finally {
      globalThis.fetch = original;
    }
    expect(sends).toBe(1);
    expect(await db().supportMessage.count()).toBe(1);
  });
});

describe("customer notification delivery (SPEC §19)", () => {
  beforeEach(resetDb);

  async function bookedCustomer(locale: "uk" | "ru" = "uk") {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const customer = await makeCustomer();
    await db().customer.update({ where: { id: customer.customerId }, data: { locale } });
    const res = await book(customer, pickupBooking(variant()));
    return { owner, customer, ...res };
  }

  it("sends the booking confirmation with real booking data; staff messages wait for the admin bot", async () => {
    const { number } = await bookedCustomer();
    const tg = fakeTelegram();
    const r = await sendClientNotifications(tg.api, { now: NOW });
    expect(r).toEqual({ sent: 1, failed: 0, retried: 0 });
    const text = String(tg.messages()[0]!.body.text);
    expect(text).toContain(number);
    expect(text).toContain("10.12.2026 10:00 – 12.12.2026 10:00");
    expect(text).toMatch(/Разом: <b>3\s600 ₴<\/b>/);
    expect(text).toContain("не оплачено");
    expect(await db().notification.count({ where: { channel: "TELEGRAM_CLIENT_BOT", status: "SENT" } })).toBe(1);
    expect(await sendClientNotifications(tg.api, { now: NOW })).toEqual({ sent: 0, failed: 0, retried: 0 }); // no duplicates
    expect(await db().notification.count({ where: { channel: "TELEGRAM_ADMIN_BOT", status: "PENDING" } })).toBeGreaterThan(0);
  });

  it("uses the customer's language and the owner's edited template", async () => {
    const { owner } = await bookedCustomer("ru");
    await setText(owner, { key: "notification.booking.confirmed", locale: "ru", value: "Бронь {number} готова! Итого {total}" });
    const tg = fakeTelegram();
    await sendClientNotifications(tg.api, { now: NOW });
    expect(String(tg.messages()[0]!.body.text)).toMatch(/^Бронь R-2026-000001 готова! Итого 3\s600 ₴$/);
  });

  it("blocked bot → FAILED without retries; rate limit and network errors → retried later", async () => {
    await bookedCustomer();
    const blocked = fakeTelegram(() => ({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }));
    expect(await sendClientNotifications(blocked.api, { now: NOW })).toEqual({ sent: 0, failed: 1, retried: 0 });
    expect((await db().customer.findFirstOrThrow()).botBlockedAt).not.toBeNull();

    await resetDb();
    await bookedCustomer();
    const limited = fakeTelegram(() => ({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 } }));
    expect(await sendClientNotifications(limited.api, { now: NOW })).toEqual({ sent: 0, failed: 0, retried: 1 });
    const n = await db().notification.findFirstOrThrow({ where: { channel: "TELEGRAM_CLIENT_BOT" } });
    expect(n.status).toBe("PENDING");
    expect(n.nextAttemptAt!.getTime()).toBe(NOW.getTime() + 7000);
    expect(await sendClientNotifications(limited.api, { now: NOW })).toEqual({ sent: 0, failed: 0, retried: 0 }); // not due yet

    const down = fakeTelegram(() => new Error("ECONNRESET"));
    let t = NOW.getTime() + 10_000;
    for (let i = 2; i <= MAX_SEND_ATTEMPTS; i++) {
      await sendClientNotifications(down.api, { now: new Date(t) });
      t += 2 * 3600_000;
    }
    expect((await db().notification.findUniqueOrThrow({ where: { id: n.id } })).status).toBe("FAILED");
  });

  it("reclaims a notification left in SENDING by a crashed worker", async () => {
    await bookedCustomer();
    await db().notification.updateMany({ where: { channel: "TELEGRAM_CLIENT_BOT" }, data: { status: "SENDING", lockedAt: new Date(NOW.getTime() - 3600_000) } });
    const tg = fakeTelegram();
    expect((await sendClientNotifications(tg.api, { now: NOW })).sent).toBe(1);
  });
});

describe("return reminders 24 / 12 / 8 / 4 h", () => {
  beforeEach(resetDb);

  it("sends each chosen threshold once, never a burst, only while the costume is out", async () => {
    const owner = await makeOwner();
    await configure(owner, { notifications: { returnReminderHours: [24, 4] } });
    const { variant } = await makeCostume(owner, { units: 2 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant())); // return 12.12.2026 10:00 Kyiv
    const deadline = new Date("2026-12-12T08:00:00Z").getTime();
    const at = (hoursBefore: number) => ({ now: new Date(deadline - hoursBefore * 3600_000) });
    expect(await enqueueReturnReminders(at(23))).toBe(0); // not handed over yet
    for (const to of ["PREPARING", "READY_TO_SHIP", "RENTAL_ACTIVE"] as const) await transitionBooking(owner, { bookingId, to }, { now: NOW });
    expect(await enqueueReturnReminders(at(30))).toBe(0);
    expect(await enqueueReturnReminders(at(23))).toBe(1);
    expect(await enqueueReturnReminders(at(20))).toBe(0);
    expect(await enqueueReturnReminders(at(3))).toBe(1);
    expect(await enqueueReturnReminders(at(1))).toBe(0);
    const keys = (await db().notification.findMany({ where: { templateKey: "return.reminder" } })).map((n) => n.dedupeKey).sort();
    expect(keys).toEqual([`return.reminder:${bookingId}:24h`, `return.reminder:${bookingId}:4h`]);

    // A rental that starts close to its deadline gets only the latest threshold.
    const second = await book(await makeCustomer(), pickupBooking(variant()));
    for (const to of ["PREPARING", "READY_TO_SHIP", "RENTAL_ACTIVE"] as const) await transitionBooking(owner, { bookingId: second.bookingId, to }, { now: NOW });
    expect(await enqueueReturnReminders(at(2))).toBe(1);
    expect(await db().notification.count({ where: { templateKey: "return.reminder", bookingId: second.bookingId } })).toBe(1);

    const tg = fakeTelegram();
    await sendClientNotifications(tg.api, { now: NOW });
    expect(tg.messages().some((m) => String(m.body.text).includes("Нагадування"))).toBe(true);
  });

  it("an empty choice disables reminders; only allowed hours are accepted", async () => {
    const owner = await makeOwner();
    await configure(owner, { notifications: { returnReminderHours: [] } });
    expect(await enqueueReturnReminders({ now: NOW })).toBe(0);
    await expectDomainError(updateSettings(owner, { notifications: { returnReminderHours: [6 as 4] } }), "VALIDATION");
  });
});
