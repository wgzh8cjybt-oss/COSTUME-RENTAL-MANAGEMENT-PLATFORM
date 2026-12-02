import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAmount, parseDates, processAdminUpdate } from "@/bots/admin/handler";
import type { ObjectStorage } from "@/server/integrations/storage";
import type { TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import { sendAdminNotifications } from "@/server/jobs/notification-sender";
import { transitionBooking } from "@/server/services/booking";
import { getSettings } from "@/server/services/settings";
import { createStaffAccount } from "@/server/services/staff";
import { book, configure, db, makeCostume, makeCustomer, makeOwner, npBooking, pickupBooking, resetDb } from "./helpers";
import { fakeTelegram } from "./fake-telegram";

const OWNER_TG = 700000001;
const STAFF_TG = 700000002;
let uid = 1;
const from = (id: number) => ({ id, first_name: "U" });
const text = (t: string, id = OWNER_TG, extra: Record<string, unknown> = {}): TelegramUpdate => ({
  update_id: uid++,
  message: { message_id: uid, from: from(id), chat: { id, type: "private" }, text: t, ...extra },
});
const press = (data: string, id = OWNER_TG): TelegramUpdate => ({
  update_id: uid++,
  callback_query: { id: `cb${uid}`, from: from(id), data, message: { message_id: 50, chat: { id, type: "private" } } },
});

class MemoryStorage implements ObjectStorage {
  objects = new Map<string, Uint8Array>();
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body);
  }
}

const saved = process.env.OWNER_TELEGRAM_ID;
afterEach(() => {
  if (saved === undefined) delete process.env.OWNER_TELEGRAM_ID;
  else process.env.OWNER_TELEGRAM_ID = saved;
});

describe("admin bot helpers", () => {
  it("parses amounts and dates", () => {
    expect(parseAmount("1 600")).toBe(160_000);
    expect(parseAmount("1600,50 грн")).toBe(160_050);
    expect(parseAmount("-5")).toBeNull();
    expect(parseDates("10.12.2026 10:00 - 12.12.2026 9:30")).toEqual([{ date: "2026-12-10", time: "10:00" }, { date: "2026-12-12", time: "09:30" }]);
    expect(parseDates("20.12.2026 – 22.12.2026")).toEqual([{ date: "2026-12-20" }, { date: "2026-12-22" }]);
  });
});

describe("admin bot (stage 5)", () => {
  let tg: ReturnType<typeof fakeTelegram>;
  let storage: MemoryStorage;
  const run = (u: TelegramUpdate, withStorage = true) => processAdminUpdate(u, { api: tg.api, storage: withStorage ? storage : null });

  beforeEach(async () => {
    await resetDb();
    tg = fakeTelegram();
    storage = new MemoryStorage();
    process.env.OWNER_TELEGRAM_ID = String(OWNER_TG);
  });

  async function setup() {
    const owner = await makeOwner();
    await configure(owner);
    return owner;
  }

  it("login with login + password binds the Telegram account; wrong passwords lock; the password message is deleted", async () => {
    const owner = await setup();
    const { login, password } = await createStaffAccount(owner, { name: "Марія Коваль", role: "STAFF" });
    expect(login).toBe("mariiakoval");
    expect(password).toMatch(/^[\w]{4}-[\w]{4}-[\w]{4}-[\w]{4}$/);
    const row = await db().staffUser.findUniqueOrThrow({ where: { login } });
    expect(row.passwordHash).not.toContain(password);

    await run(text("/start", STAFF_TG));
    expect(tg.lastText()).toContain("Введіть логін");
    await run(text(login, STAFF_TG));
    await run(text("wrong-password", STAFF_TG));
    expect(tg.calls.some((c) => c.method === "deleteMessage")).toBe(true);
    expect(tg.lastText()).toContain("Невірний логін або пароль");
    await run(text(login, STAFF_TG));
    await run(text(password!, STAFF_TG));
    expect(tg.lastText()).toContain("Вітаємо, Марія Коваль");
    expect((await db().staffUser.findUniqueOrThrow({ where: { login } })).telegramId).toBe(BigInt(STAFF_TG));

    // A stranger's button press is refused and audited.
    await run(press("bk:00000000-0000-0000-0000-000000000000", 99999));
    expect(tg.calls.some((c) => c.method === "answerCallbackQuery" && c.body.text === "Немає доступу")).toBe(true);
    expect(await db().auditLog.count({ where: { action: "auth.staff_denied", success: false } })).toBe(1);

    // 5 wrong passwords → locked even with the right one.
    const second = await createStaffAccount(owner, { name: "Олег", role: "STAFF" });
    await run(text("/start", 700000003));
    for (let i = 0; i < 5; i++) {
      await run(text(second.login, 700000003));
      await run(text("nope-nope", 700000003));
    }
    await run(text(second.login, 700000003));
    await run(text(second.password!, 700000003));
    expect(tg.lastText()).toContain("Забагато невдалих спроб");
  });

  it("owner from OWNER_TELEGRAM_ID gets the menu; search, card, status buttons and duplicate updates", async () => {
    await setup();
    const { variant } = await makeCostume(await makeOwnerLike());
    const { bookingId, number } = await book(await makeCustomer(), pickupBooking(variant()));
    const start = text("/start");
    await run(start);
    expect(JSON.stringify(tg.calls.at(-1)!.body.reply_markup)).toContain("⚙️ Налаштування");
    expect((await run(start)).duplicate).toBe(true);

    await run(text(number));
    expect(tg.lastText()).toContain(number);
    expect(tg.buttons()).toContain(`bk:${bookingId}`);
    await run(press(`bk:${bookingId}`));
    expect(tg.lastText()).toContain("Підтверджено");
    expect(tg.buttons()).toContain(`st:PRE:${bookingId}`);
    await run(press(`st:PRE:${bookingId}`));
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("PREPARING");
    await run(text("🆕 Нові"));
    expect(tg.lastText()).toContain("немає");
    await run(text("📦 До видачі"));
    expect(tg.lastText()).toContain(number);
  });

  it("payment and deposit flows record money once; withholding needs finance rights and confirmation", async () => {
    const owner = await setup();
    const { variant } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await run(press(`a:pay:${bookingId}`));
    expect(tg.buttons()).toContain("amt:160000");
    await run(press("amt:160000"));
    await run(press("pm:CASH"));
    await run(press("pm:CASH")); // double tap: state is gone, nothing happens
    expect(await db().ledgerEntry.count({ where: { bookingId, type: "PAYMENT" } })).toBe(1);
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).paymentStatus).toBe("PAID");

    await run(press(`a:dep:${bookingId}`));
    await run(text("2000"));
    await run(press("pm:CARD_TRANSFER"));
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).depositStatus).toBe("PAID");

    // Staff without finance: no withhold button; a forged press is refused by the service.
    const { login, password } = await createStaffAccount(owner, { name: "Ірина", role: "STAFF" });
    await run(text("/start", STAFF_TG));
    await run(text(login, STAFF_TG));
    await run(text(password!, STAFF_TG));
    tg.reset();
    await run(press(`bk:${bookingId}`, STAFF_TG));
    expect(tg.buttons()).not.toContain(`a:depw:${bookingId}`);
    expect(tg.buttons()).toContain(`a:pay:${bookingId}`);
    await run(press(`a:depw:${bookingId}`, STAFF_TG));
    await run(text("500", STAFF_TG));
    await run(text("пляма", STAFF_TG));
    await run(press("ok:withhold", STAFF_TG));
    expect(tg.lastText()).toContain("Недостатньо прав");

    await run(press(`a:depw:${bookingId}`));
    await run(text("500"));
    await run(text("пляма на рукаві"));
    expect(tg.lastText()).toContain("Утримати із завдатку");
    await run(press("ok:withhold"));
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.depositStatus).toBe("WITHHELD");
  });

  it("cancel asks for confirmation; TTN, dates, reassign and items buttons call the services", async () => {
    const owner = await setup();
    const a = await makeCostume(owner, { units: 3 });
    const np = await book(await makeCustomer(), npBooking(a.variant()));
    await run(press(`a:ttn:${np.bookingId}`));
    await run(press("tt:OUT"));
    await run(text("2045 0000 0000 01"));
    expect((await db().novaPoshtaWaybill.findFirstOrThrow()).number).toBe("20450000000001");

    const p = await book(await makeCustomer(), pickupBooking(a.variant()));
    await run(press(`a:dates:${p.bookingId}`));
    await run(text("10.12.2026 10:00 - 13.12.2026 10:00"));
    expect((await db().booking.findUniqueOrThrow({ where: { id: p.bookingId } })).billableDays).toBe(3);
    expect(tg.texts().some((t) => t.includes("Дати змінено"))).toBe(true);

    const slot = await db().bookingItemUnit.findFirstOrThrow({ where: { bookingItem: { bookingId: p.bookingId } } });
    await run(press(`a:reas:${p.bookingId}`));
    await run(press("ru:0"));
    const moved = await db().bookingItemUnit.findUniqueOrThrow({ where: { id: slot.id } });
    expect(moved.unitId).not.toBe(slot.unitId);

    await run(press(`a:items:${p.bookingId}`));
    await run(press("ci:+:0"));
    await run(press("ci:save"));
    expect((await db().bookingItem.findFirstOrThrow({ where: { bookingId: p.bookingId, isActive: true } })).quantity).toBe(2);

    await run(press(`a:cncl:${p.bookingId}`));
    await run(press("nr"));
    expect(tg.lastText()).toContain("Точно скасувати");
    expect((await db().booking.findUniqueOrThrow({ where: { id: p.bookingId } })).status).toBe("RESERVED");
    await run(press("ok:cancel"));
    expect((await db().booking.findUniqueOrThrow({ where: { id: p.bookingId } })).status).toBe("CANCELLED");
  });

  it("return inspection wizard closes the booking; support replies reach the customer outbox", async () => {
    const owner = await setup();
    const { variant, units } = await makeCostume(owner, { inflatable: true });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    for (const to of ["PREPARING", "READY_TO_SHIP", "RENTAL_ACTIVE", "RETURNED"] as const) await transitionBooking(owner, { bookingId, to });
    await run(press(`a:insp:${bookingId}`));
    for (const [k, v] of [["c", 1], ["d", 0], ["g", 0], ["b", 1], ["t", 1]] as const) await run(press(`in:${k}:${v}`));
    expect(tg.buttons()).toContain("io:READY");
    await run(press("io:READY"));
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("COMPLETED");
    expect((await db().costumeUnit.findUniqueOrThrow({ where: { id: units.ONE![0]! } })).state).toBe("AVAILABLE");

    const customer = await db().customer.findFirstOrThrow();
    const question = await db().supportMessage.create({ data: { customerId: customer.id, direction: "IN", text: "Є динозавр?" } });
    await run(press(`sr:${question.id}`));
    await run(text("Так, є два, бронюйте в каталозі 🙂"));
    expect(await db().supportMessage.count({ where: { direction: "OUT" } })).toBe(1);
    const n = await db().notification.findFirstOrThrow({ where: { templateKey: "support.reply" } });
    expect(n).toMatchObject({ channel: "TELEGRAM_CLIENT_BOT", status: "PENDING", customerId: customer.id });
  });

  it("owner edits settings and staff; staff cannot open settings", async () => {
    const owner = await setup();
    await run(press("sf:mh"));
    await run(text("48"));
    expect((await getSettings()).rental.minRentalHours).toBe(48);
    await run(press("sv:rr:12"));
    expect((await getSettings()).notifications.returnReminderHours).toEqual([24, 12, 4, 2]);
    await run(press("sf:op"));
    await run(text("фікс 150"));
    expect((await getSettings()).rental.overduePenalty).toEqual({ mode: "FIXED_PER_DAY", amountPerDay: 15_000 });

    await run(press("stf:add"));
    await run(text("Анна Шевченко"));
    await run(press("stf:role:FIN"));
    const created = tg.lastText();
    const login = created.match(/Логін: <code>([^<]+)<\/code>/)?.[1];
    const password = created.match(/Пароль: <code>([^<]+)<\/code>/)?.[1];
    expect(login).toBe("annashevchenko");
    await run(text("/start", STAFF_TG));
    await run(text(login!, STAFF_TG));
    await run(text(password!, STAFF_TG));
    const anna = await db().staffUser.findUniqueOrThrow({ where: { login: login! } });
    expect(anna).toMatchObject({ telegramId: BigInt(STAFF_TG), permissions: ["finance"] });
    await run(text("⚙️ Налаштування", STAFF_TG));
    expect(tg.lastText()).toContain("Недостатньо прав");

    // The owner removes Anna from the team for good (D-068): confirm first, then access ends.
    tg.reset();
    await run(text("👥 Співробітники"));
    expect(tg.buttons()).toContain(`stf:del:${anna.id}`);
    await run(press(`stf:del:${anna.id}`));
    expect(tg.lastText()).toContain("назавжди");
    expect((await db().staffUser.findUniqueOrThrow({ where: { id: anna.id } })).deletedAt).toBeNull();
    await run(press(`stf:delok:${anna.id}`));
    expect(tg.texts().some((t) => t.includes("видалено з команди"))).toBe(true);
    expect(await db().staffUser.findUniqueOrThrow({ where: { id: anna.id } })).toMatchObject({ isActive: false, telegramId: null, login: null });
    expect(tg.lastText()).not.toContain("Анна Шевченко");
    await run(text("⚙️ Налаштування", STAFF_TG));
    expect(tg.lastText()).not.toContain("Недостатньо прав");
    void owner;
  });

  it("photos and prices are edited in the panel (Mini App): the bot opens the catalog and the order there (D-062)", async () => {
    const owner = await setup();
    const savedBase = process.env.APP_BASE_URL;
    process.env.APP_BASE_URL = "https://panel.example.com";
    try {
      const sentUrl = (url: string) => tg.calls.some((c) => JSON.stringify(c.body.reply_markup ?? {}).includes(url));
      await run(text("📷 Фото і ціни"));
      expect(tg.lastText()).toContain("Каталог → костюм");
      expect(sentUrl("https://panel.example.com/admin/catalog")).toBe(true);
      // A photo sent to the chat is not stored: the bot points to the panel.
      const photo = { photo: [{ file_id: "big", width: 900, height: 1200 }] };
      await run(text("", OWNER_TG, { text: undefined, ...photo }));
      expect(tg.lastText()).toContain("«📷 Додати фото»");
      expect(storage.objects.size).toBe(0);
      expect(await db().productPhoto.count()).toBe(0);
      // Order card: «✏️ Змінити ціни» opens this order in the panel.
      const { variant } = await makeCostume(owner);
      const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
      await run(press(`bk:${bookingId}`));
      expect(sentUrl(`https://panel.example.com/admin/orders/${bookingId}`)).toBe(true);
    } finally {
      if (savedBase === undefined) delete process.env.APP_BASE_URL;
      else process.env.APP_BASE_URL = savedBase;
    }
  });

  it("staff notifications: card with buttons for linked staff, cancelled for accounts not logged in", async () => {
    const owner = await setup();
    await createStaffAccount(owner, { name: "Ще не увійшов", role: "STAFF" });
    const ownerRow = await db().staffUser.findFirstOrThrow({ where: { role: "OWNER", telegramId: { not: null } } });
    const { variant } = await makeCostume(owner);
    const { number, bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    const r = await sendAdminNotifications(tg.api);
    expect(r.sent).toBe(1);
    const msg = tg.calls.find((c) => c.method === "sendMessage")!;
    expect(msg.body.chat_id).toBe(ownerRow.telegramId!.toString());
    expect(String(msg.body.text)).toContain("Нове бронювання");
    expect(String(msg.body.text)).toContain(number);
    expect(JSON.stringify(msg.body.reply_markup)).toContain(`a:pay:${bookingId}`);
    expect(await db().notification.count({ where: { channel: "TELEGRAM_ADMIN_BOT", status: "CANCELLED" } })).toBe(1);
  });

  /** makeOwner() creates an owner with a random Telegram id; the bot owner comes from OWNER_TELEGRAM_ID. */
  async function makeOwnerLike() {
    return makeOwner();
  }
});
