import { beforeEach, describe, expect, it } from "../helpers/test-api";
import { resetDb, testDb } from "../helpers/db";
import { createCustomer, createRental } from "../helpers/fixtures";
import { createClientBot } from "../../src/server/telegram/client-bot";
import { formatUah } from "../../src/server/telegram/format";
import { setSetting } from "../../src/server/services/settings";
import type { TgUpdate, TgUser } from "../../src/server/telegram/types";

const db = testDb();
const MINI_APP = "https://app.example.test/";

interface Sent {
  chatId: number | string;
  text: string;
  extra: any;
}

function setup(miniAppUrl: string | null = MINI_APP) {
  const sent: Sent[] = [];
  const answered: string[] = [];
  const api = {
    sendMessage: async (chatId: number | string, text: string, extra: any = {}) => {
      sent.push({ chatId, text, extra });
      return {} as any;
    },
    answerCallbackQuery: async (id: string) => {
      answered.push(id);
      return true as const;
    },
  };
  return { handle: createClientBot({ db, api, miniAppUrl }), sent, answered };
}

let updateId = 0;
const person = (id: number, extra: Partial<TgUser> = {}): TgUser => ({ id, first_name: "Олена", ...extra });
const message = (from: TgUser, text: string, chatType: "private" | "group" = "private"): TgUpdate => ({
  update_id: ++updateId,
  message: { message_id: 1, from, chat: { id: chatType === "private" ? from.id : -100123, type: chatType }, date: 1, text },
});
const press = (from: TgUser, data: string): TgUpdate => ({
  update_id: ++updateId,
  callback_query: { id: `cb${updateId}`, from, data, message: { message_id: 1, chat: { id: from.id, type: "private" }, date: 1 } },
});
const buttons = (s: Sent) => (s.extra.reply_markup?.inline_keyboard ?? []).flat() as any[];

describe("client bot", () => {
  beforeEach(resetDb);

  it("/start registers the user and shows the catalog button when the Mini App is configured", async () => {
    const { handle, sent } = setup();
    await handle(message(person(777, { username: "olena" }), "/start"));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Costume Rental");
    expect(buttons(sent[0]!).some((b) => b.web_app?.url === MINI_APP)).toBe(true);
    const [user] = await db.query<{ telegram_username: string }>("SELECT telegram_username FROM users WHERE telegram_id = 777");
    expect(user!.telegram_username).toBe("olena");
  });

  it("/start without a Mini App address is honest about it and shows no dead button", async () => {
    const { handle, sent } = setup(null);
    await handle(message(person(777), "/start"));
    expect(sent[0]!.text).toContain("ще підключається");
    expect(buttons(sent[0]!).some((b) => "web_app" in b)).toBe(false);
    expect(buttons(sent[0]!).map((b) => b.callback_data)).toEqual(["my_rentals", "terms"]);
  });

  it("keeps one user row when /start is sent repeatedly and refreshes the profile", async () => {
    const { handle } = setup();
    await handle(message(person(777, { first_name: "Стара" }), "/start"));
    await handle(message(person(777, { first_name: "Нова" }), "/start@costume_bot"));
    const rows = await db.query<{ first_name: string }>("SELECT first_name FROM users WHERE telegram_id = 777");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.first_name).toBe("Нова");
  });

  it("/rentals with no bookings shows the empty state", async () => {
    const { handle, sent } = setup();
    await handle(message(person(777), "/rentals"));
    expect(sent[0]!.text).toContain("поки немає оренд");
  });

  it("/rentals lists only the 5 newest rentals of this user, never someone else's", async () => {
    const { handle, sent } = setup();
    const me = await createCustomer(db, { telegramId: 777 });
    const other = await createCustomer(db, { telegramId: 888 });
    for (let day = 1; day <= 7; day++) {
      await createRental(db, { customerId: me.customerId, number: `R-2026-00000${day}`, createdAt: `2026-11-0${day}T10:00:00Z` });
    }
    await createRental(db, { customerId: other.customerId, number: "R-2026-000099" });
    await handle(message(person(777), "/rentals"));
    const labels = buttons(sent[0]!).map((b) => b.text as string);
    expect(labels).toHaveLength(5);
    expect(labels[0]).toContain("R-2026-000007");
    expect(labels.join(" ")).not.toContain("R-2026-000099");
    expect(labels.join(" ")).not.toContain("R-2026-000002");
    expect(labels[0]).toContain("Заброньовано");
  });

  it("shows rental details with Ukrainian statuses, DD.MM.YYYY dates and separate rent and deposit", async () => {
    const { handle, sent, answered } = setup();
    const me = await createCustomer(db, { telegramId: 777 });
    const rental = await createRental(db, {
      customerId: me.customerId,
      number: "R-2026-000001",
      paymentStatus: "PARTIALLY_PAID",
      depositStatus: "PAID",
      deliveryMethod: "NOVA_POSHTA",
      rentTotalMinor: 160000,
      depositMinor: 200000,
      items: [{ name: "Надувний динозавр", size: "L", quantity: 2 }],
    });
    await handle(press(person(777), `rental:${rental.id}`));
    expect(answered).toHaveLength(1);
    const body = sent[0]!.text;
    expect(body).toContain("R-2026-000001");
    expect(body).toContain("20.12.2026 – 22.12.2026");
    expect(body).toContain("Нова пошта");
    expect(body).toContain("• Надувний динозавр (L) × 2");
    expect(body).toContain(`Оренда: ${formatUah(160000)}`);
    expect(body).toContain(`Застава: ${formatUah(200000)} (Заставу внесено)`);
    expect(body).toContain("Оплата: Оплачено частково");
  });

  it("does not reveal a rental to a user who guesses its id", async () => {
    const { handle, sent } = setup();
    const owner = await createCustomer(db, { telegramId: 777 });
    await createCustomer(db, { telegramId: 888 });
    const rental = await createRental(db, { customerId: owner.customerId, number: "R-2026-000042" });
    await handle(press(person(888), `rental:${rental.id}`));
    expect(sent[0]!.text).toContain("Оренду не знайдено");
    expect(sent[0]!.text).not.toContain("R-2026-000042");
  });

  it("ignores forged or stale callback data without failing", async () => {
    const { handle, sent, answered } = setup();
    await handle(press(person(777), "rental:not-a-uuid"));
    await handle(press(person(777), "rental:00000000-0000-0000-0000-000000000000"));
    await handle(press(person(777), "admin:delete_everything"));
    expect(answered).toHaveLength(3);
    expect(sent.map((s) => s.text.includes("Оренду не знайдено"))).toEqual([true, true]);
  });

  it("escapes HTML in names coming from the catalog", async () => {
    const { handle, sent } = setup();
    const me = await createCustomer(db, { telegramId: 777 });
    const rental = await createRental(db, { customerId: me.customerId, items: [{ name: "Дракон <b>x</b> & Co" }] });
    await handle(press(person(777), `rental:${rental.id}`));
    expect(sent[0]!.text).toContain("Дракон &lt;b&gt;x&lt;/b&gt; &amp; Co");
    expect(sent[0]!.text).not.toContain("<b>x</b>");
  });

  it("never answers in groups or to other bots", async () => {
    const { handle, sent } = setup();
    await handle(message(person(777), "/rentals", "group"));
    await handle(message(person(555, { is_bot: true }), "/start"));
    expect(sent).toHaveLength(0);
    const rows = await db.query("SELECT 1 FROM users");
    expect(rows).toHaveLength(0);
  });

  it("/terms shows the admin's text as plain text, or says it is not filled in", async () => {
    const { handle, sent } = setup();
    await handle(message(person(777), "/terms"));
    expect(sent[0]!.text).toContain("ще не заповнені");
    await setSetting(db, "rental_terms", "Повернення до 18:00. <Увага> застава повертається після огляду.");
    await handle(message(person(777), "/terms"));
    expect(sent[1]!.text).toContain("<Увага>");
    expect(sent[1]!.extra.parse_mode).toBeUndefined();
  });

  it("uses an admin-edited message template when one is configured", async () => {
    const { handle, sent } = setup();
    await setSetting(db, "client_messages", { "client.welcome": "Власне вітання від адміна" });
    await handle(message(person(777), "/start"));
    expect(sent[0]!.text).toContain("Власне вітання від адміна");
  });

  it("records a blocked bot from my_chat_member and clears it when the user comes back", async () => {
    const { handle } = setup();
    await handle(message(person(777), "/start"));
    await handle({
      update_id: ++updateId,
      my_chat_member: { chat: { id: 777, type: "private" }, from: person(777), date: 1, new_chat_member: { status: "kicked", user: person(1) } },
    });
    const blocked = await db.query<{ blocked: boolean }>("SELECT bot_blocked_at IS NOT NULL AS blocked FROM users WHERE telegram_id = 777");
    expect(blocked[0]!.blocked).toBe(true);
    await handle(message(person(777), "/start"));
    const back = await db.query<{ blocked: boolean }>("SELECT bot_blocked_at IS NOT NULL AS blocked FROM users WHERE telegram_id = 777");
    expect(back[0]!.blocked).toBe(false);
  });
});
