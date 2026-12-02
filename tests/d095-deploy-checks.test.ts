import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as me from "@/app/api/admin/me/route";
import * as login from "@/app/api/admin/login/route";
import * as team from "@/app/api/admin/staff/route";
import * as booking from "@/app/api/admin/bookings/[id]/route";
import * as control from "@/app/api/admin/control/route";
import * as controlItem from "@/app/api/admin/control/[id]/route";
import { processAdminUpdate } from "@/bots/admin/handler";
import type { TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import { sendAdminNotifications } from "@/server/jobs/notification-sender";
import { transitionBooking } from "@/server/services/booking";
import { createStaffAccount, loginStaff } from "@/server/services/staff";
import { book, configure, db, makeCostume, makeCustomer, pickupBooking, resetDb } from "./helpers";
import { fakeTelegram } from "./fake-telegram";

/**
 * Before the deploy of D-087…D-094 (owner 02.12.2026: «Сделай еще пару тестов, перепроверь все»): the same handlers
 * the panel calls when the owner and a worker press the buttons, the admin bot and its message sender.
 */
const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
const OWNER_ID = 810000001;
const WORKER_ID = 810000002;

function initData(userId: number) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "T" }) });
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(ADMIN_TOKEN).digest()).update(dcs).digest("hex"));
  return p.toString();
}
const req = (path: string, userId: number, body?: unknown) =>
  new Request(`http://localhost${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `tma ${initData(userId)}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const saved = { token: process.env.TELEGRAM_ADMIN_BOT_TOKEN, owner: process.env.OWNER_TELEGRAM_ID, base: process.env.APP_BASE_URL };
afterEach(() => {
  vi.unstubAllGlobals();
  for (const [k, v] of [["TELEGRAM_ADMIN_BOT_TOKEN", saved.token], ["OWNER_TELEGRAM_ID", saved.owner], ["APP_BASE_URL", saved.base]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(async () => {
  await resetDb();
  process.env.TELEGRAM_ADMIN_BOT_TOKEN = ADMIN_TOKEN;
  process.env.OWNER_TELEGRAM_ID = String(OWNER_ID);
  process.env.APP_BASE_URL = "https://example.test";
});

describe("before the deploy: the owner adds a worker in the panel (D-089, D-094)", () => {
  it("«Створити» → the admin bot sends the welcome with the position, login and password → the worker logs into the panel", async () => {
    // The worker has opened the admin bot once (no access yet).
    const tg = fakeTelegram();
    const start: TelegramUpdate = { update_id: 1, message: { message_id: 1, from: { id: WORKER_ID, first_name: "M", username: "Maksym_Koval" }, chat: { id: WORKER_ID, type: "private" }, text: "/start" } };
    await processAdminUpdate(start, { api: tg.api, storage: null });

    // Telegram as the panel's server sees it: getMe for the link, sendMessage for the welcome.
    const telegram: Array<{ method: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const method = String(url).split("/").pop()!;
      telegram.push({ method, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      const result = method === "getMe" ? { id: 1, username: "CostumeRentalManagerBot", first_name: "Bot" } : { message_id: 7 };
      return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "content-type": "application/json" } });
    });

    const res = await team.POST(req("/api/admin/staff", OWNER_ID, {
      name: "Коваль Максим", telegramUsername: "@Maksym_Koval", position: "Менеджер з видачі",
      phone: "067 123 45 67", homeAddress: "Київ", registrationAddress: "Житомир", notes: "особисте",
    }));
    expect(res.status).toBe(201);
    const created = (await res.json()) as { login: string; password: string | null; welcomeSent: boolean; botLink: string | null };
    expect(created).toMatchObject({ password: null, welcomeSent: true, botLink: "https://t.me/CostumeRentalManagerBot?start=team" });

    const welcome = telegram.find((c) => c.method === "sendMessage")!;
    expect(welcome.body.chat_id).toBe(String(WORKER_ID));
    const text = String(welcome.body.text);
    expect(text).toContain("Вітаємо в нашій команді, <b>Коваль Максим</b>!");
    expect(text).toContain("Вас обрано на посаду: <b>Менеджер з видачі</b>.");
    expect(text).toContain(`Логін: <code>${created.login}</code>`);
    for (const secret of ["+380", "067", "Житомир", "особисте"]) expect(text).not.toContain(secret);
    expect(JSON.stringify(welcome.body.reply_markup)).toContain("https://example.test/admin");
    const password = /Пароль: <code>([^<]+)<\/code>/.exec(text)![1]!;

    // The team list shows it was sent; the owner's own notes stay in the panel.
    const list = (await (await team.GET(req("/api/admin/staff", OWNER_ID))).json()) as { staff: Array<Record<string, unknown>> };
    expect(list.staff.find((s) => s.login === created.login)).toMatchObject({
      telegramUsername: "maksym_koval", position: "Менеджер з видачі", phone: "+380671234567", notes: "особисте", welcomePending: false,
    });

    // The worker logs into the panel with what came in the welcome; a worker's cabinet, not the owner's.
    expect((await login.POST(req("/api/admin/login", WORKER_ID, { login: created.login, password }))).status).toBe(200);
    const mine = (await (await me.GET(req("/api/admin/me", WORKER_ID))).json()) as { staff: { position: string }; can: Record<string, boolean> };
    expect(mine.staff.position).toBe("Менеджер з видачі");
    expect(mine.can).toEqual({ bookings: true, catalog: false, finance: false, settings: false, staff: false, customers: false, broadcasts: false });
    expect((await team.GET(req("/api/admin/staff", WORKER_ID))).status).toBe(403);
  });
});

describe("before the deploy: a worker hands a costume over through the check (D-092, D-093)", () => {
  it("wrong costume → 409, the owner's admin bot gets the message (the worker's does not); right → handed over; the owner reviews", async () => {
    const ownerRow = await db().staffUser.create({ data: { telegramId: BigInt(OWNER_ID), name: "Власник", role: "OWNER" } });
    const owner = { type: "STAFF" as const, staffId: ownerRow.id, role: "OWNER" as const, permissions: [] };
    await configure(owner);
    const acc = await createStaffAccount(owner, { name: "Коваль Максим" });
    await loginStaff(BigInt(WORKER_ID), acc.login, acc.password!);
    const costume = await makeCostume(owner, { units: 2 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(costume.variant()));
    await transitionBooking(owner, { bookingId, to: "PREPARING" });
    await transitionBooking(owner, { bookingId, to: "READY_TO_SHIP" });
    const order = await db().booking.findUniqueOrThrow({ where: { id: bookingId }, include: { items: { include: { units: { include: { unit: true } } } } } });
    const right = order.items[0]!.units[0]!.unit.inventoryNumber;
    const other = (await db().costumeUnit.findFirstOrThrow({ where: { productId: costume.product.id, inventoryNumber: { not: right } } })).inventoryNumber;

    // A plain «Видано» button is refused for the worker too.
    expect((await booking.POST(req(`/api/admin/bookings/${bookingId}`, WORKER_ID, { type: "status", to: "RENTAL_ACTIVE" }), ctx(bookingId))).status).toBe(409);

    const wrong = await booking.POST(req(`/api/admin/bookings/${bookingId}`, WORKER_ID, { type: "handover", unitNumbers: [other], customerCheck: order.number }), ctx(bookingId));
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as { error: { code: string } }).error.code).toBe("CONTROL_MISMATCH");

    // The message sender delivers it: to the owner's chat, not the worker's.
    const tg = fakeTelegram();
    await sendAdminNotifications(tg.api);
    const alerts = tg.calls.filter((c) => c.method === "sendMessage" && String(c.body.text).includes("Перевірка видачі не пройшла"));
    expect(alerts.map((c) => c.body.chat_id)).toEqual([String(OWNER_ID)]);
    expect(String(alerts[0]!.body.text)).toContain("Коваль Максим");
    expect(String(alerts[0]!.body.text)).toContain(`${other} — не з цього замовлення`);

    // The worker cannot see the owner's list; the owner can and marks it reviewed.
    expect((await control.GET(req("/api/admin/control", WORKER_ID))).status).toBe(403);
    const problems = ((await (await control.GET(req("/api/admin/control", OWNER_ID))).json()) as { problems: Array<{ id: string; reviewedAt: string | null }> }).problems;
    expect(problems).toHaveLength(1);
    expect((await (await controlItem.POST(req(`/api/admin/control/${problems[0]!.id}`, OWNER_ID, {}), ctx(problems[0]!.id))).json())).toEqual({ reviewed: true });

    const ok = await booking.POST(req(`/api/admin/bookings/${bookingId}`, WORKER_ID, { type: "handover", unitNumbers: [right], customerCheck: order.number.slice(-6) }), ctx(bookingId));
    expect(ok.status).toBe(200);
    const fresh = (await ok.json()) as { booking: { status: string }; checks: Array<{ ok: boolean; staff: string }> };
    expect(fresh.booking.status).toBe("RENTAL_ACTIVE");
    expect(fresh.checks[0]).toMatchObject({ ok: true, staff: "Коваль Максим" });
  });
});
