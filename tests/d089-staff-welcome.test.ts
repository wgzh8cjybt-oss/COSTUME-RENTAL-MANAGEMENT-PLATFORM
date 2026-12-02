import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processAdminUpdate } from "@/bots/admin/handler";
import type { TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import {
  createStaffAccount, deleteStaff, loginStaff, resendStaffWelcome, resetStaffPassword, updateStaffProfile, welcomeNewStaff,
} from "@/server/services/staff";
import { db, expectDomainError, makeOwner, makeStaff, resetDb } from "./helpers";
import { fakeTelegram } from "./fake-telegram";

/**
 * Owner 01.12.2026 (D-089): «пишу юзернейм, нажимаю создать, и ему пишется приветственное сообщение, где логин и
 * пароль… поздравляем вас, вы были выбраны»; «у тебя такая-то должность»; «номер телефона… адрес, место прописки —
 * мне как дополнительное»; «не вся информация, которую я записал для себя».
 */
const OWNER_TG = 710000001;
const MAX_TG = 710000002;
let uid = 1;
const text = (t: string, id: number, username?: string): TelegramUpdate => ({
  update_id: uid++,
  message: { message_id: uid, from: { id, first_name: "U", ...(username ? { username } : {}) }, chat: { id, type: "private" }, text: t },
});

const saved = process.env.OWNER_TELEGRAM_ID;
afterEach(() => {
  if (saved === undefined) delete process.env.OWNER_TELEGRAM_ID;
  else process.env.OWNER_TELEGRAM_ID = saved;
});

const MAX = {
  name: "Коваль Максим", telegramUsername: "@Maksym_Koval", position: "Менеджер з видачі", phone: "067 123 45 67",
  homeAddress: "Київ, вул. Січових Стрільців, 5", registrationAddress: "Житомир, вул. Миру, 1", notes: "Ключі від складу — у нього",
};

describe("team: username, position, welcome with the login and password (D-089)", () => {
  let tg: ReturnType<typeof fakeTelegram>;
  const run = (u: TelegramUpdate) => processAdminUpdate(u, { api: tg.api, storage: null });

  beforeEach(async () => {
    await resetDb();
    tg = fakeTelegram();
    process.env.OWNER_TELEGRAM_ID = String(OWNER_TG);
  });

  it("the person writes to the admin bot → the welcome with the position, login and password, once; private notes never go out", async () => {
    const owner = await makeOwner();
    const created = await createStaffAccount(owner, MAX);
    expect(created).toMatchObject({ login: "kovalmaksym", password: null, welcome: "pending", telegramUsername: "maksym_koval" });
    const row = await db().staffUser.findUniqueOrThrow({ where: { id: created.staffId } });
    expect(row).toMatchObject({ telegramUsername: "maksym_koval", phone: "+380671234567", passwordHash: null, telegramId: null, welcomeSentAt: null });
    await expectDomainError(createStaffAccount(owner, { name: "Інший", telegramUsername: "maksym_koval" }), "CONFLICT"); // one per username

    // Someone else gets the usual login prompt, nothing more.
    await run(text("/start", 710000099, "stranger_1"));
    expect(tg.lastText()).toContain("Вхід для співробітників");

    process.env.APP_BASE_URL = "https://example.test";
    await run(text("/start", MAX_TG, "Maksym_Koval"));
    delete process.env.APP_BASE_URL;
    const welcome = tg.texts().find((t) => t.includes("Вітаємо в нашій команді"))!;
    // The welcome opens the panel too (the person can log in there).
    const welcomeCall = tg.calls.find((c) => c.method === "sendMessage" && String(c.body.text).includes("Вітаємо в нашій команді"))!;
    expect(JSON.stringify(welcomeCall.body.reply_markup)).toContain("https://example.test/admin");
    expect(welcome).toContain("Коваль Максим");
    expect(welcome).toContain("Вас обрано на посаду: <b>Менеджер з видачі</b>");
    expect(welcome).toContain("Логін: <code>kovalmaksym</code>");
    const password = /Пароль: <code>([^<]+)<\/code>/.exec(welcome)![1]!;
    for (const secret of ["+380", "067", "Січових", "Житомир", "Ключі"]) expect(tg.texts().join("\n")).not.toContain(secret);
    expect(tg.lastText()).toBe("Введіть логін:");
    expect((await db().staffUser.findUniqueOrThrow({ where: { id: created.staffId } })).welcomeSentAt).not.toBeNull();

    // Once: the next message does not make a new password.
    tg.reset();
    await run(text("kovalmaksym", MAX_TG, "Maksym_Koval"));
    expect(tg.texts().join("\n")).not.toContain("Вітаємо в нашій команді");
    await run(text(password, MAX_TG, "Maksym_Koval"));
    expect(tg.lastText()).toContain("Вітаємо, Коваль Максим! Ви увійшли в адмін-бот.");
    expect(tg.lastText()).toContain("Ваша посада: Менеджер з видачі.");
    expect((await db().staffUser.findUniqueOrThrow({ where: { id: created.staffId } })).telegramId).toBe(BigInt(MAX_TG));
    expect(await db().auditLog.count({ where: { action: "staff.welcome_sent", entityId: created.staffId } })).toBe(1);
  });

  it("a failed send changes nothing and the next message tries again", async () => {
    const owner = await makeOwner();
    const { staffId } = await createStaffAccount(owner, { name: "Олена", telegramUsername: "olena_k", position: "Кур'єр" });
    await expect(welcomeNewStaff({ id: MAX_TG, username: "olena_k" }, async () => { throw new Error("network"); })).rejects.toThrow("network");
    expect(await db().staffUser.findUniqueOrThrow({ where: { id: staffId } })).toMatchObject({ passwordHash: null, welcomeSentAt: null });

    let sent = "";
    expect(await welcomeNewStaff({ id: MAX_TG, username: "OLENA_K" }, async (t) => { sent = t; })).toBe(true);
    expect(sent).toContain("Вас обрано на посаду: <b>Кур'єр</b>.");
    expect(await welcomeNewStaff({ id: MAX_TG, username: "olena_k" }, async () => {})).toBe(false); // once
    expect(await welcomeNewStaff({ id: MAX_TG }, async () => {})).toBe(false); // no username — nothing to match
  });

  it("«Надіслати привітання знову»: the old password stops working, a new one comes with the next message", async () => {
    const owner = await makeOwner();
    const { staffId, login } = await createStaffAccount(owner, { name: "Олена", telegramUsername: "olena_k" });
    let first = "";
    await welcomeNewStaff({ id: MAX_TG, username: "olena_k" }, async (t) => { first = t; });
    const oldPassword = /Пароль: <code>([^<]+)<\/code>/.exec(first)![1]!;

    await resendStaffWelcome(owner, { staffId });
    await expectDomainError(loginStaff(BigInt(MAX_TG), login, oldPassword), "UNAUTHENTICATED");
    let second = "";
    expect(await welcomeNewStaff({ id: MAX_TG, username: "olena_k" }, async (t) => { second = t; })).toBe(true);
    const newPassword = /Пароль: <code>([^<]+)<\/code>/.exec(second)![1]!;
    expect(newPassword).not.toBe(oldPassword);
    await loginStaff(BigInt(MAX_TG), login, newPassword);
    await expectDomainError(resendStaffWelcome(owner, { staffId }), "CONFLICT"); // already logged in

    // «Пароль — мені»: the owner takes the password, the bot does not send one.
    const other = await createStaffAccount(owner, { name: "Ігор", telegramUsername: "igor_r" });
    const shown = await resetStaffPassword(owner, { staffId: other.staffId });
    expect(shown.password).toBeTruthy();
    expect(await welcomeNewStaff({ id: 710000005, username: "igor_r" }, async () => {})).toBe(false);
  });

  it("the owner edits the card; only the owner sees and changes it; a removed person frees the username", async () => {
    const owner = await makeOwner();
    const { staffId } = await createStaffAccount(owner, MAX);
    await updateStaffProfile(owner, { staffId, position: "Старший менеджер", phone: "", notes: null, telegramUsername: "t.me/maks_koval" });
    expect(await db().staffUser.findUniqueOrThrow({ where: { id: staffId } })).toMatchObject({
      position: "Старший менеджер", phone: null, notes: null, telegramUsername: "maks_koval", homeAddress: MAX.homeAddress,
    });
    await expectDomainError(updateStaffProfile(owner, { staffId, phone: "12345" }), "VALIDATION");
    await expectDomainError(updateStaffProfile(owner, { staffId, telegramUsername: "a b" }), "VALIDATION");
    await expectDomainError(updateStaffProfile(await makeStaff(), { staffId, position: "x" }), "FORBIDDEN");
    await expectDomainError(createStaffAccount(await makeStaff(), { name: "Хтось", telegramUsername: "someone_1" }), "FORBIDDEN");

    await deleteStaff(owner, { staffId });
    expect(await welcomeNewStaff({ id: MAX_TG, username: "maks_koval" }, async () => {})).toBe(false);
    const again = await createStaffAccount(owner, { name: "Коваль Максим", telegramUsername: "maks_koval" }); // the username is free again
    expect(again.welcome).toBe("pending");
  });
});
