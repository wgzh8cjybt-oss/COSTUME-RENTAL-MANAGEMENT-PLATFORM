import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processAdminUpdate } from "@/bots/admin/handler";
import type { TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import { createStaffAccount } from "@/server/services/staff";
import { book, configure, makeCostume, makeCustomer, makeOwner, pickupBooking, resetDb } from "./helpers";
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

const saved = { owner: process.env.OWNER_TELEGRAM_ID, base: process.env.APP_BASE_URL };
afterEach(() => {
  for (const [key, value] of [["OWNER_TELEGRAM_ID", saved.owner], ["APP_BASE_URL", saved.base]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Owner 30.11 (D-062): prices are changed in the panel (Mini App), not in a chat dialog. */
describe("admin bot: «✏️ Змінити ціни» opens the order in the panel (D-061, D-062)", () => {
  let tg: ReturnType<typeof fakeTelegram>;
  const run = (u: TelegramUpdate) => processAdminUpdate(u, { api: tg.api, storage: null });
  const priceButton = () =>
    tg.calls
      .flatMap((c) => ((c.body.reply_markup as { inline_keyboard?: Array<Array<{ text: string; web_app?: { url: string } }>> } | undefined)?.inline_keyboard ?? []).flat())
      .find((b) => b.text === "✏️ Змінити ціни");

  beforeEach(async () => {
    await resetDb();
    tg = fakeTelegram();
    process.env.OWNER_TELEGRAM_ID = String(OWNER_TG);
    process.env.APP_BASE_URL = "https://panel.example.com";
  });

  it("finance users get a Mini App button to this order; staff without finance get none", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));

    await run(press(`bk:${bookingId}`));
    expect(priceButton()).toEqual({ text: "✏️ Змінити ціни", web_app: { url: `https://panel.example.com/admin/orders/${bookingId}` } });

    const { login, password } = await createStaffAccount(owner, { name: "Ірина", role: "STAFF" });
    await run(text("/start", STAFF_TG));
    await run(text(login, STAFF_TG));
    await run(text(password!, STAFF_TG));
    tg.reset();
    await run(press(`bk:${bookingId}`, STAFF_TG));
    expect(priceButton()).toBeUndefined();
  });
});
