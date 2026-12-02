import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processAdminUpdate } from "@/bots/admin/handler";
import type { TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import { createStaffAccount, resendStaffWelcome, updateStaffProfile, welcomeKnownStaff } from "@/server/services/staff";
import { db, makeOwner, resetDb } from "./helpers";
import { fakeTelegram } from "./fake-telegram";

/**
 * Owner 02.12.2026 (D-094): «чтобы после добавления юзернейма и нажатия добавить работника ему присылалось
 * приветственное сообщение, где будет логин и пароль». Telegram lets a bot write only to people who opened it:
 * someone who already wrote to the admin bot gets the welcome at once; anyone else — when they press «Старт».
 */
const MAX_TG = 720000002;
let uid = 1;
const text = (t: string, id: number, username?: string): TelegramUpdate => ({
  update_id: uid++,
  message: { message_id: uid, from: { id, first_name: "M", ...(username ? { username } : {}) }, chat: { id, type: "private" }, text: t },
});
const saved = process.env.OWNER_TELEGRAM_ID;
afterEach(() => {
  if (saved === undefined) delete process.env.OWNER_TELEGRAM_ID;
  else process.env.OWNER_TELEGRAM_ID = saved;
});

describe("the welcome goes at once to someone who already opened the admin bot (D-094)", () => {
  let tg: ReturnType<typeof fakeTelegram>;
  const run = (u: TelegramUpdate) => processAdminUpdate(u, { api: tg.api, storage: null });
  beforeEach(async () => {
    await resetDb();
    tg = fakeTelegram();
    process.env.OWNER_TELEGRAM_ID = "720000001";
  });

  it("opened the bot first → «Створити» sends the login and password now; they log in with them", async () => {
    await run(text("/start", MAX_TG, "Maksym_Koval")); // no access yet: the usual login prompt
    expect(tg.lastText()).toContain("Вхід для співробітників");
    expect(await db().adminBotContact.findUniqueOrThrow({ where: { telegramId: BigInt(MAX_TG) } })).toMatchObject({ username: "maksym_koval" });

    const owner = await makeOwner();
    const created = await createStaffAccount(owner, { name: "Коваль Максим", telegramUsername: "@maksym_koval", position: "Менеджер з видачі" });
    const sent: Array<{ chatId: bigint; text: string }> = [];
    expect(await welcomeKnownStaff(created.staffId, async (chatId, t) => { sent.push({ chatId, text: t }); })).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.chatId).toBe(BigInt(MAX_TG));
    expect(sent[0]!.text).toContain("Вітаємо в нашій команді, <b>Коваль Максим</b>!");
    expect(sent[0]!.text).toContain("Вас обрано на посаду: <b>Менеджер з видачі</b>.");
    expect(sent[0]!.text).toContain(`Логін: <code>${created.login}</code>`);
    const password = /Пароль: <code>([^<]+)<\/code>/.exec(sent[0]!.text)![1]!;

    // Once: a second try sends nothing, and writing to the bot does not send another welcome.
    expect(await welcomeKnownStaff(created.staffId, async () => { throw new Error("must not send"); })).toBe(false);
    tg.reset();
    await run(text(created.login, MAX_TG, "Maksym_Koval"));
    expect(tg.texts().join("\n")).not.toContain("Вітаємо в нашій команді");
    await run(text(password, MAX_TG, "Maksym_Koval"));
    expect(tg.lastText()).toContain("Ви увійшли в адмін-бот.");
    expect(tg.lastText()).toContain("Ваша посада: Менеджер з видачі.");
    expect((await db().staffUser.findUniqueOrThrow({ where: { id: created.staffId } })).telegramId).toBe(BigInt(MAX_TG));
  });

  it("added the old way (password handed out, no username): add the username, «Надіслати привітання» → it goes (D-097)", async () => {
    await run(text("/start", MAX_TG, "Maksym_Koval"));
    const owner = await makeOwner();
    const old = await createStaffAccount(owner, { name: "Коваль Максим" }); // before D-089: login + password shown to the owner
    expect(old.password).toBeTruthy();
    await updateStaffProfile(owner, { staffId: old.staffId, telegramUsername: "@maksym_koval", position: "Кур'єр" });
    expect(await welcomeKnownStaff(old.staffId, async () => {})).toBe(false); // the old password is still there
    await resendStaffWelcome(owner, { staffId: old.staffId }); // the panel button
    const sent: string[] = [];
    expect(await welcomeKnownStaff(old.staffId, async (_chat, t) => { sent.push(t); })).toBe(true);
    expect(sent[0]).toContain("Вас обрано на посаду: <b>Кур'єр</b>.");
    expect(sent[0]).toContain(`Логін: <code>${old.login}</code>`);
  });

  it("never opened the bot, or a month ago, or already in the team → waits for «Старт»; a failed send changes nothing", async () => {
    const owner = await makeOwner();
    const a = await createStaffAccount(owner, { name: "Олена", telegramUsername: "olena_k" });
    expect(await welcomeKnownStaff(a.staffId, async () => {})).toBe(false); // never wrote to the bot

    const NOW = new Date("2026-12-02T08:00:00Z");
    await db().adminBotContact.create({ data: { telegramId: 720000005n, username: "olena_k", lastSeenAt: new Date("2026-10-01T08:00:00Z") } });
    expect(await welcomeKnownStaff(a.staffId, async () => {}, NOW)).toBe(false); // too old: the username may be someone else's now

    await db().adminBotContact.update({ where: { telegramId: 720000005n }, data: { lastSeenAt: NOW } });
    await expect(welcomeKnownStaff(a.staffId, async () => { throw new Error("network"); }, NOW)).rejects.toThrow("network");
    expect(await db().staffUser.findUniqueOrThrow({ where: { id: a.staffId } })).toMatchObject({ passwordHash: null, welcomeSentAt: null });
    expect(await welcomeKnownStaff(a.staffId, async () => {}, NOW)).toBe(true);

    // «Надіслати привітання знову» before logging in: a new password goes at once.
    await resendStaffWelcome(owner, { staffId: a.staffId });
    expect(await welcomeKnownStaff(a.staffId, async () => {}, NOW)).toBe(true);

    // That Telegram account is already someone in the team: no welcome to it under another name.
    const b = await createStaffAccount(owner, { name: "Ігор", telegramUsername: "igor_r" });
    await db().adminBotContact.create({ data: { telegramId: 720000006n, username: "igor_r", lastSeenAt: NOW } });
    await db().staffUser.update({ where: { id: a.staffId }, data: { telegramId: 720000006n } });
    expect(await welcomeKnownStaff(b.staffId, async () => {}, NOW)).toBe(false);
  });
});
