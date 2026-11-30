import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processAdminUpdate } from "@/bots/admin/handler";
import { renderClientNotification } from "@/bots/client/render";
import type { TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import { createStaffAccount } from "@/server/services/staff";
import { book, configure, db, makeCostume, makeCustomer, makeOwner, pickupBooking, resetDb } from "./helpers";
import { fakeTelegram } from "./fake-telegram";

const OWNER_TG = 710000001;
const STAFF_TG = 710000002;
let uid = 1;
const from = (id: number) => ({ id, first_name: "U" });
const text = (t: string, id = OWNER_TG): TelegramUpdate => ({
  update_id: uid++,
  message: { message_id: uid, from: from(id), chat: { id, type: "private" }, text: t },
});
const press = (data: string, id = OWNER_TG): TelegramUpdate => ({
  update_id: uid++,
  callback_query: { id: `cb${uid}`, from: from(id), data, message: { message_id: 50, chat: { id, type: "private" } } },
});
const plain = (s: string) => s.replace(/\s/g, " ");

/** One line of the conversation, for the example shown to the owner (BOT_TRANSCRIPT=path). */
type Line = { who: "owner" | "bot" | "client"; text: string; buttons?: string[][] };

const saved = process.env.OWNER_TELEGRAM_ID;
afterEach(() => {
  if (saved === undefined) delete process.env.OWNER_TELEGRAM_ID;
  else process.env.OWNER_TELEGRAM_ID = saved;
});

describe("admin bot: «✏️ Змінити ціни» of an order (D-061)", () => {
  let tg: ReturnType<typeof fakeTelegram>;
  const run = (u: TelegramUpdate) => processAdminUpdate(u, { api: tg.api, storage: null });

  beforeEach(async () => {
    await resetDb();
    tg = fakeTelegram();
    process.env.OWNER_TELEGRAM_ID = String(OWNER_TG);
  });

  async function setup() {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { dayPrice: 70_000, deposit: 150_000 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant())); // 2 days: 1 400 ₴ + 1 500 ₴
    return { owner, bookingId };
  }

  it("price per day → reason → confirmation: the order, the journal and the customer's message change", async () => {
    const { bookingId } = await setup();
    const transcript: Line[] = [];
    const step = async (said: string | null, u: TelegramUpdate) => {
      if (said) transcript.push({ who: "owner", text: said });
      const before = tg.calls.length;
      await run(u);
      for (const c of tg.calls.slice(before)) {
        if (c.method !== "sendMessage" && c.method !== "editMessageText") continue;
        const kb = (c.body.reply_markup as { inline_keyboard?: Array<Array<{ text: string }>> } | undefined)?.inline_keyboard;
        transcript.push({ who: "bot", text: String(c.body.text), ...(kb ? { buttons: kb.map((r) => r.map((b) => b.text)) } : {}) });
      }
    };

    await step(null, press(`bk:${bookingId}`));
    expect(tg.buttons()).toContain(`a:prc:${bookingId}`);
    await step("✏️ Змінити ціни", press(`a:prc:${bookingId}`));
    expect(plain(tg.lastText())).toContain("Оренда: <b>1 400 ₴</b> (700 ₴ за добу)");
    await step("Ціна за добу", press("pr:day"));
    expect(tg.lastText()).toContain("Нова ціна за добу");
    await step("600", text("600"));
    expect(tg.lastText()).toContain("Причина зміни");
    await step("знижка постійному клієнту", text("знижка постійному клієнту"));
    const confirm = plain(tg.lastText());
    expect(confirm).toContain("Оренда: 1 400 ₴ → <b>1 200 ₴</b> (600 ₴ за добу)");
    expect(confirm).toContain("Застава: 1 500 ₴ (без змін)");
    expect(confirm).toContain("Разом: 2 900 ₴ → <b>2 700 ₴</b>");
    await step("✅ Так, змінити", press("ok:prices"));
    await run(press("ok:prices")); // double tap: the state is gone, nothing happens

    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b).toMatchObject({ rentAmount: 120_000, depositAmount: 150_000, totalDue: 270_000 });
    expect(await db().ledgerEntry.count({ where: { bookingId, type: "CHARGE_ADJUSTMENT" } })).toBe(1);
    expect(plain(tg.texts().join("\n"))).toContain("✅ Ціни змінено: оренда 1 200 ₴, застава 1 500 ₴, разом 2 700 ₴");
    expect(tg.lastText()).toContain("Ціни змінено вручну: знижка постійному клієнту");

    const n = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey: "booking.prices_changed" } });
    const msg = await renderClientNotification(db(), { templateKey: n.templateKey, payload: n.payload, bookingId, locale: "uk" });
    transcript.push({ who: "client", text: msg!.text });
    if (process.env.BOT_TRANSCRIPT) writeFileSync(process.env.BOT_TRANSCRIPT, JSON.stringify(transcript, null, 2));
  });

  it("deposit to 0, the same amount changes nothing, staff without finance has no button", async () => {
    const { owner, bookingId } = await setup();
    await run(press(`a:prc:${bookingId}`));
    await run(press("pr:dep"));
    await run(text("сто"));
    expect(tg.lastText()).toContain("Вкажіть суму числом");
    await run(text("0"));
    await run(text("без застави для школи"));
    await run(press("ok:prices"));
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).depositAmount).toBe(0);

    await run(press(`a:prc:${bookingId}`));
    await run(press("pr:rent"));
    await run(text("1400"));
    expect(tg.texts().join("\n")).toContain("Сума та сама");
    expect(await db().notification.count({ where: { bookingId, templateKey: "booking.prices_changed" } })).toBe(1);

    const { login, password } = await createStaffAccount(owner, { name: "Ірина", role: "STAFF" });
    await run(text("/start", STAFF_TG));
    await run(text(login, STAFF_TG));
    await run(text(password, STAFF_TG));
    tg.reset();
    await run(press(`bk:${bookingId}`, STAFF_TG));
    expect(tg.buttons()).not.toContain(`a:prc:${bookingId}`);
    await run(press(`a:prc:${bookingId}`, STAFF_TG));
    expect(tg.lastText()).toContain("⛔");
  });
});
