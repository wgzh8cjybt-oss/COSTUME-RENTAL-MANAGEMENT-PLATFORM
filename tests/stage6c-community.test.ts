import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processClientUpdate } from "@/bots/client/handler";
import type { TelegramUpdate, TelegramUser } from "@/server/integrations/telegram/bot-api";
import { setupBots } from "@/server/integrations/telegram/setup";
import { DELETE_CLIENT_MESSAGE_JOB, deleteClientMessage } from "@/server/jobs/handlers";
import { sendClientNotifications } from "@/server/jobs/notification-sender";
import { cancelBooking } from "@/server/services/booking";
import { createBroadcast, listBroadcasts } from "@/server/services/broadcasts";
import { setMarketingConsent } from "@/server/services/customers";
import { notifyCustomer, Template } from "@/server/services/notifications";
import { updateSettings } from "@/server/services/settings";
import { createStaffAccount, loginStaff } from "@/server/services/staff";
import * as me from "@/app/api/admin/me/route";
import * as customersRoute from "@/app/api/admin/customers/route";
import * as customerRoute from "@/app/api/admin/customers/[id]/route";
import * as broadcastsRoute from "@/app/api/admin/broadcasts/route";
import { fakeTelegram, type Call } from "./fake-telegram";
import { book, configure, db, expectDomainError, makeCostume, makeOwner, makeStaff, pickupBooking, resetDb } from "./helpers";

/** Stage 6C (D-058): group membership, questionnaire, consent, erasure, broadcasts, owner's panel. */

const respond = (call: Call) =>
  call.method === "getMe"
    ? { ok: true, result: { id: 42, username: "TestRentBot", first_name: "Rent" } }
    : { ok: true, result: { message_id: 77 } };

let uid = 1000;
const GROUP = { id: -1001234567890, type: "supergroup", title: "Святкове сяйво · клуб" };
const BOT_USER: TelegramUser = { id: 42, is_bot: true, first_name: "Rent" };
const person = (id: number, over: Partial<TelegramUser> = {}): TelegramUser =>
  ({ id, first_name: "Марія", last_name: "Коваль", username: "maria_k", language_code: "uk", ...over });

const chatMember = (user: TelegramUser, from: string, to: string): TelegramUpdate => ({
  update_id: uid++,
  chat_member: { chat: GROUP, from: user, date: 1_800_000_000, old_chat_member: { status: from, user }, new_chat_member: { status: to, user } },
});
const botStatus = (to: string): TelegramUpdate => ({
  update_id: uid++,
  my_chat_member: { chat: GROUP, from: person(1), date: 1_800_000_000 + uid, old_chat_member: { status: "left", user: BOT_USER }, new_chat_member: { status: to, user: BOT_USER } },
});
const serviceJoin = (user: TelegramUser): TelegramUpdate => ({ update_id: uid++, message: { message_id: uid, from: user, chat: GROUP, new_chat_members: [user] } });
const groupText = (user: TelegramUser, text: string): TelegramUpdate => ({ update_id: uid++, message: { message_id: uid, from: user, chat: GROUP, text } });
const text = (user: TelegramUser, t: string): TelegramUpdate => ({ update_id: uid++, message: { message_id: uid, from: user, chat: { id: user.id, type: "private" }, text: t } });
const contact = (user: TelegramUser, phone: string, ownerId = user.id): TelegramUpdate =>
  ({ update_id: uid++, message: { message_id: uid, from: user, chat: { id: user.id, type: "private" }, contact: { phone_number: phone, user_id: ownerId } } });
const press = (user: TelegramUser, data: string): TelegramUpdate =>
  ({ update_id: uid++, callback_query: { id: `cb${uid}`, from: user, data, message: { message_id: 5, chat: { id: user.id, type: "private" } } } });

const sent = (calls: Call[], method = "sendMessage") => calls.filter((c) => c.method === method);
const customerOf = (user: TelegramUser) => db().customer.findUniqueOrThrow({ where: { telegramId: BigInt(user.id) } });

/** Runs the whole questionnaire for a person and returns the fake Telegram used. */
async function fillQuestionnaire(user: TelegramUser, consent: "mk:yes" | "mk:no" = "mk:yes") {
  const tg = fakeTelegram(respond);
  for (const u of [text(user, "/start g"), press(user, "pf:start"), press(user, "pf:first"), text(user, "Ковальчук"), contact(user, "380671234567"), press(user, consent)]) {
    await processClientUpdate(u, tg.api);
  }
  return tg;
}

const ENV = ["APP_BASE_URL", "TELEGRAM_CLIENT_BOT_TOKEN", "TELEGRAM_ADMIN_BOT_TOKEN", "OWNER_TELEGRAM_ID"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("stage 6C — group, questionnaire, consent, broadcasts", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.APP_BASE_URL = "https://miniapp.example.test";
  });

  it("group: bot status is remembered and staff told; members recorded and greeted once; group chatter ignored", async () => {
    const owner = await makeOwner();
    const tg = fakeTelegram(respond);
    await processClientUpdate(botStatus("administrator"), tg.api);
    expect((await db().telegramGroup.findUniqueOrThrow({ where: { chatId: BigInt(GROUP.id) } })).botStatus).toBe("administrator");
    expect(await db().notification.count({ where: { templateKey: "admin.group_status" } })).toBe(1);

    const maria = person(700001);
    const before = Date.now();
    await processClientUpdate(chatMember(maria, "left", "member"), tg.api);
    const customer = await customerOf(maria);
    expect(customer.source).toBe("GROUP");
    expect((await db().groupMember.findFirstOrThrow({ where: { customerId: customer.id } })).status).toBe("member");
    const welcome = sent(tg.calls).filter((c) => c.body.chat_id === String(GROUP.id));
    expect(welcome).toHaveLength(1);
    expect(String(welcome[0]!.body.text)).toContain("Марія");
    expect(JSON.stringify(welcome[0]!.body.reply_markup)).toContain("https://t.me/TestRentBot?start=g");
    const job = await db().job.findFirstOrThrow({ where: { type: DELETE_CLIENT_MESSAGE_JOB } });
    expect(job.payload).toEqual({ chatId: String(GROUP.id), messageId: 77 });
    expect(job.runAt.getTime() - before).toBeGreaterThanOrEqual(10 * 60_000 - 1000);

    // The same join reported again as a service message: no second greeting.
    await processClientUpdate(serviceJoin(maria), tg.api);
    // Group messages are never answered and never become support messages.
    await processClientUpdate(groupText(maria, "Привіт усім! Є костюм ельфа?"), tg.api);
    expect(sent(tg.calls).filter((c) => c.body.chat_id === String(GROUP.id))).toHaveLength(1);
    expect(await db().supportMessage.count()).toBe(0);

    await processClientUpdate(chatMember(maria, "member", "left"), tg.api);
    const left = await db().groupMember.findFirstOrThrow({ where: { customerId: customer.id } });
    expect(left.status).toBe("left");
    expect(left.leftAt).not.toBeNull();

    // Greeting switched off by the owner: members are still recorded.
    await updateSettings(owner, { community: { welcomeEnabled: false } });
    await processClientUpdate(serviceJoin(person(700002, { first_name: "Олег" })), tg.api);
    expect(await db().groupMember.count()).toBe(2);
    expect(sent(tg.calls).filter((c) => c.body.chat_id === String(GROUP.id))).toHaveLength(1);

    // The delete job removes the greeting; an already deleted message is not an error.
    const del = fakeTelegram();
    await deleteClientMessage(del.api, job.payload);
    expect(sent(del.calls, "deleteMessage")[0]!.body).toEqual({ chat_id: String(GROUP.id), message_id: 77 });
    const gone = fakeTelegram(() => ({ ok: false, error_code: 400, description: "Bad Request: message to delete not found" }));
    await expect(deleteClientMessage(gone.api, job.payload)).resolves.toBeUndefined();
  });

  it("questionnaire: name → surname → phone (own contact = verified) → consent; answers survive Telegram renames", async () => {
    const maria = person(700010);
    const tg = fakeTelegram(respond);
    // Nothing is asked up front: /start and the group link only greet (owner's rule, D-058).
    await processClientUpdate(text(maria, "/start g"), tg.api);
    expect(tg.texts()).toHaveLength(1);
    expect(tg.buttons()).not.toContain("pf:start");
    expect(await db().botConversation.count()).toBe(0);
    // The questionnaire is optional: «👤 Мій профіль» → «📝 Заповнити анкету».
    await processClientUpdate(press(maria, "profile"), tg.api);
    expect(tg.lastText()).toContain("Ваш профіль");
    expect(tg.buttons()).toContain("pf:start");
    await processClientUpdate(press(maria, "pf:start"), tg.api);
    expect(tg.lastText()).toContain("Як вас звати");
    expect(tg.buttons()).toContain("pf:first");
    await processClientUpdate(text(maria, "https://spam.example"), tg.api);
    expect(tg.lastText()).toContain("лише ім'я");
    await processClientUpdate(press(maria, "pf:first"), tg.api); // «✔️ Марія» from the Telegram profile
    expect(tg.lastText()).toContain("прізвище");
    await processClientUpdate(text(maria, "Ковальчук"), tg.api);
    const phoneAsk = sent(tg.calls).at(-1)!.body;
    expect(JSON.stringify(phoneAsk.reply_markup)).toContain('"request_contact":true');
    await processClientUpdate(text(maria, "12345"), tg.api);
    expect(tg.lastText()).toContain("Не схоже на український номер");
    await processClientUpdate(contact(maria, "380671234567"), tg.api);
    expect(JSON.stringify(sent(tg.calls).at(-2)!.body.reply_markup)).toContain("remove_keyboard");
    expect(tg.buttons()).toContain("mk:yes");
    await processClientUpdate(press(maria, "mk:yes"), tg.api);
    expect(tg.lastText()).toContain("Анкету збережено");

    let c = await customerOf(maria);
    expect(c).toMatchObject({
      profileFirstName: "Марія", profileLastName: "Ковальчук", phone: "+380671234567", phoneVerified: true, marketingConsent: true,
    });
    expect(c.profileCompletedAt).not.toBeNull();
    const audit = await db().auditLog.findMany({ where: { entityId: c.id, action: "customer.marketing_consent" } });
    expect(audit.map((a) => a.data)).toEqual([{ via: "questionnaire" }]);

    // A renamed Telegram profile updates firstName only; the questionnaire answer stays.
    await processClientUpdate(text({ ...maria, first_name: "Mary" }, "Дякую!"), tg.api);
    c = await customerOf(maria);
    expect(c.firstName).toBe("Mary");
    expect(c.profileFirstName).toBe("Марія");

    // Someone else's contact is accepted but not marked verified; a foreign number is refused.
    const oleh = person(700011, { first_name: "Олег" });
    const tg2 = fakeTelegram(respond);
    for (const u of [text(oleh, "/start g"), press(oleh, "pf:start"), text(oleh, "Олег"), text(oleh, "Петренко")]) await processClientUpdate(u, tg2.api);
    await processClientUpdate(contact(oleh, "+48501234567"), tg2.api);
    expect(tg2.lastText()).toContain("Не схоже на український номер");
    await processClientUpdate(contact(oleh, "0501234567", 999), tg2.api);
    expect(await customerOf(oleh)).toMatchObject({ phone: "+380501234567", phoneVerified: false });
  });

  it("consent: /unsubscribe, profile buttons and the button under a broadcast; every change audited", async () => {
    const maria = person(700020);
    await fillQuestionnaire(maria);
    const tg = fakeTelegram(respond);
    await processClientUpdate(text(maria, "/unsubscribe"), tg.api);
    expect((await customerOf(maria)).marketingConsent).toBe(false);
    expect(tg.lastText()).toContain("відписалися");
    await processClientUpdate(text(maria, "/profile"), tg.api);
    expect(tg.lastText()).toContain("не підписані");
    expect(tg.buttons()).toContain("sub");
    await processClientUpdate(press(maria, "sub"), tg.api);
    expect((await customerOf(maria)).marketingConsent).toBe(true);
    await processClientUpdate(press(maria, "unsub"), tg.api);
    expect((await customerOf(maria)).marketingConsent).toBe(false);
    const c = await customerOf(maria);
    const history = await db().auditLog.findMany({ where: { entityId: c.id }, orderBy: { createdAt: "asc" } });
    expect(history.map((h) => [h.action, (h.data as { via: string }).via])).toEqual([
      ["customer.marketing_consent", "questionnaire"],
      ["customer.marketing_opt_out", "command"],
      ["customer.marketing_consent", "profile"],
      ["customer.marketing_opt_out", "broadcast_button"],
    ]);
  });

  it("erasure: refused while a booking is open, then personal data removed and bookings kept", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const variantId = (await makeCostume(owner)).variant();
    const maria = person(700030);
    await fillQuestionnaire(maria);
    await processClientUpdate(serviceJoin(maria), fakeTelegram(respond).api);
    const c = await customerOf(maria);
    const { bookingId } = await book({ type: "CUSTOMER", customerId: c.id }, { ...pickupBooking(variantId), idempotencyKey: randomUUID() });

    const tg = fakeTelegram(respond);
    await processClientUpdate(press(maria, "del"), tg.api);
    expect(tg.buttons()).toContain("del:yes");
    await processClientUpdate(press(maria, "del:yes"), tg.api);
    expect(tg.lastText()).toContain("незавершене бронювання");
    expect((await db().customer.findUniqueOrThrow({ where: { id: c.id } })).anonymizedAt).toBeNull();

    await cancelBooking(owner, { bookingId, reason: "Клієнт передумав" });
    await processClientUpdate(press(maria, "del:yes"), tg.api);
    expect(tg.lastText()).toContain("Ваші дані видалено");
    const erased = await db().customer.findUniqueOrThrow({ where: { id: c.id } });
    expect(erased).toMatchObject({
      telegramId: null, firstName: null, lastName: null, username: null, phone: null, profileFirstName: null,
      profileLastName: null, marketingConsent: false,
    });
    expect(erased.anonymizedAt).not.toBeNull();
    expect(await db().groupMember.count({ where: { customerId: c.id } })).toBe(0);
    expect(await db().booking.count({ where: { id: bookingId, customerId: c.id } })).toBe(1); // accounting record stays
    expect(await db().auditLog.count({ where: { entityId: c.id, action: "customer.anonymized" } })).toBe(1);

    // Coming back later starts from scratch.
    await processClientUpdate(text(maria, "/start"), tg.api);
    expect(await db().customer.count({ where: { telegramId: BigInt(maria.id) } })).toBe(1);
    expect((await customerOf(maria)).id).not.toBe(c.id);
  });

  it("broadcasts: owner only, consenting reachable people only, idempotent, after transactional messages, with unsubscribe", async () => {
    const owner = await makeOwner();
    const staff = await makeStaff(["finance"]);
    const mk = (n: number, data: Record<string, unknown> = {}) =>
      db().customer.create({ data: { telegramId: BigInt(5000 + n), firstName: `C${n}`, marketingConsent: true, marketingConsentAt: new Date(), ...data } });
    const subscribed = await mk(1);
    const later = await mk(2);
    await mk(3, { marketingConsent: false });
    await mk(4, { botBlockedAt: new Date() });
    await mk(5, { anonymizedAt: new Date(), telegramId: null });

    await expectDomainError(createBroadcast(staff, { text: "Привіт", segment: "SUBSCRIBERS", idempotencyKey: "bc-staff-0001" }), "FORBIDDEN");
    await expectDomainError(createBroadcast(owner, { text: "Привіт", segment: "SUBSCRIBERS_FROM_GROUP", idempotencyKey: "bc-group-0001" }), "VALIDATION");

    const body = { text: "Знижка <b>10%</b> & подарунок 🎁", segment: "SUBSCRIBERS", idempotencyKey: "bc-key-0001" } as const;
    const first = await createBroadcast(owner, body);
    expect(first).toMatchObject({ duplicate: false, broadcast: { recipients: 2 } });
    expect((await createBroadcast(owner, body)).duplicate).toBe(true);
    expect(await db().broadcast.count()).toBe(1);
    expect(await db().notification.count({ where: { broadcastId: first.broadcast.id } })).toBe(2);
    await expect(db().broadcast.update({ where: { id: first.broadcast.id }, data: { text: "змінено" } })).rejects.toThrow();

    // A transactional message queued later still goes first.
    await db().$transaction((tx) => notifyCustomer(tx, { customerId: subscribed.id, template: Template.SUPPORT_REPLY, eventKey: "r1", payload: { text: "Відповідь менеджера" } }));
    await db().$transaction((tx) => setMarketingConsent(tx, later.id, false, "command")); // unsubscribed after queueing
    const tg = fakeTelegram(respond);
    await sendClientNotifications(tg.api, { limit: 1 });
    expect(tg.lastText()).toContain("Відповідь менеджера");
    await sendClientNotifications(tg.api, { limit: 10 });
    const broadcastMsg = sent(tg.calls).find((c) => String(c.body.text).includes("Знижка"))!;
    expect(broadcastMsg.body.text).toBe("Знижка &lt;b&gt;10%&lt;/b&gt; &amp; подарунок 🎁");
    expect(JSON.stringify(broadcastMsg.body.reply_markup)).toContain('"callback_data":"unsub"');
    expect(JSON.stringify(broadcastMsg.body.reply_markup)).toContain("https://miniapp.example.test/");
    expect(sent(tg.calls).filter((c) => String(c.body.text).includes("Знижка"))).toHaveLength(1);

    const [history] = await listBroadcasts(owner);
    expect(history!.stats).toEqual({ sent: 1, failed: 0, pending: 0, cancelled: 1 });
  });

  it("panel: owner sees customers (search, filters, card with bookings) and sends broadcasts; staff are refused", async () => {
    const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
    const OWNER_ID = 810000101;
    const STAFF_ID = 810000102;
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = ADMIN_TOKEN;
    process.env.OWNER_TELEGRAM_ID = String(OWNER_ID);
    const initData = (userId: number) => {
      const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "T" }) });
      const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
      p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(ADMIN_TOKEN).digest()).update(dcs).digest("hex"));
      return p.toString();
    };
    const req = (path: string, userId: number, init: RequestInit = {}) =>
      new Request(`http://localhost${path}`, { ...init, headers: { authorization: `tma ${initData(userId)}`, "content-type": "application/json" } });
    const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

    const owner = await makeOwner();
    await configure(owner);
    const variantId = (await makeCostume(owner)).variant();
    const maria = person(700040);
    await fillQuestionnaire(maria);
    await processClientUpdate(serviceJoin(maria), fakeTelegram(respond).api);
    await fillQuestionnaire(person(700041, { first_name: "Олег", last_name: "Іваненко", username: "oleh" }), "mk:no");
    const c = await customerOf(maria);
    await book({ type: "CUSTOMER", customerId: c.id }, { ...pickupBooking(variantId), idempotencyKey: randomUUID() });

    expect((await (await me.GET(req("/api/admin/me", OWNER_ID))).json()).can).toMatchObject({ customers: true, broadcasts: true });
    const all = await (await customersRoute.GET(req("/api/admin/customers", OWNER_ID))).json();
    expect(all.counts).toEqual({ all: 2, subscribed: 1, group: 1, bookings: 1 });
    const found = await (await customersRoute.GET(req("/api/admin/customers?q=0671234", OWNER_ID))).json();
    expect(found.customers).toHaveLength(2); // both entered +380671234567 in fillQuestionnaire
    const subscribedOnly = await (await customersRoute.GET(req("/api/admin/customers?filter=subscribed&q=Марія", OWNER_ID))).json();
    expect(subscribedOnly.customers.map((x: { name: string }) => x.name)).toEqual(["Марія Ковальчук"]);
    const byUsername = await (await customersRoute.GET(req("/api/admin/customers?q=@oleh", OWNER_ID))).json();
    expect(byUsername.customers.map((x: { name: string }) => x.name)).toEqual(["Олег Ковальчук"]);

    const card = await (await customerRoute.GET(req("/x", OWNER_ID), ctx(c.id))).json();
    expect(card.customer).toMatchObject({ name: "Марія Ковальчук", phone: "+380671234567", phoneVerified: true, marketingConsent: true, source: "BOT" });
    expect(card.groups).toEqual([expect.objectContaining({ title: GROUP.title, status: "member" })]);
    expect(card.bookings).toHaveLength(1);
    expect(card.bookings[0].totalDue).toBeGreaterThan(0);
    expect(card.consentHistory).toEqual([expect.objectContaining({ consent: true, via: "questionnaire" })]);

    const post = (userId: number, b: unknown) => broadcastsRoute.POST(req("/api/admin/broadcasts", userId, { method: "POST", body: JSON.stringify(b) }));
    const payload = { text: "Нові костюми до Миколая 🎅", segment: "SUBSCRIBERS", withCatalogButton: true, idempotencyKey: "panel-bc-0001" };
    expect((await post(OWNER_ID, payload)).status).toBe(201);
    expect((await post(OWNER_ID, payload)).status).toBe(200); // double tap: same broadcast
    const list = await (await broadcastsRoute.GET(req("/api/admin/broadcasts", OWNER_ID))).json();
    expect(list.broadcasts).toHaveLength(1);
    expect(list.recipients).toEqual({ SUBSCRIBERS: 1, SUBSCRIBERS_WITH_BOOKINGS: 1, SUBSCRIBERS_FROM_GROUP: 1 });

    const acc = await createStaffAccount(owner, { name: "Ірина", role: "STAFF" });
    await loginStaff(BigInt(STAFF_ID), acc.login, acc.password!);
    expect((await customersRoute.GET(req("/api/admin/customers", STAFF_ID))).status).toBe(403);
    expect((await customerRoute.GET(req("/x", STAFF_ID), ctx(c.id))).status).toBe(403);
    expect((await broadcastsRoute.GET(req("/api/admin/broadcasts", STAFF_ID))).status).toBe(403);
    expect((await post(STAFF_ID, { ...payload, idempotencyKey: "panel-bc-0002" })).status).toBe(403);
  });

  it("bot setup: the client bot listens to group membership and offers /profile", async () => {
    process.env.APP_BASE_URL = "https://bots.example.test";
    process.env.TELEGRAM_CLIENT_BOT_TOKEN = "123456:TEST-token-abcdef";
    const tg = fakeTelegram(respond);
    await setupBots(() => {}, { client: tg.api, admin: null });
    const hook = sent(tg.calls, "setWebhook")[0]!.body;
    expect(hook.url).toBe("https://bots.example.test/api/telegram/client");
    expect(hook.allowed_updates).toEqual(["message", "callback_query", "chat_member", "my_chat_member"]);
    const commands = sent(tg.calls, "setMyCommands").flatMap((c) => (c.body.commands as Array<{ command: string }>).map((x) => x.command));
    expect(commands).toContain("profile");
  });
});
