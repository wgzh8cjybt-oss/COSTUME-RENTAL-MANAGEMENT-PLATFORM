import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setStorageOverride, type ObjectStorage } from "@/server/integrations/storage";
import { createStaffAccount, loginStaff } from "@/server/services/staff";
import * as me from "@/app/api/admin/me/route";
import * as bookings from "@/app/api/admin/bookings/route";
import * as booking from "@/app/api/admin/bookings/[id]/route";
import * as products from "@/app/api/admin/products/route";
import * as product from "@/app/api/admin/products/[id]/route";
import * as units from "@/app/api/admin/products/[id]/units/route";
import * as kit from "@/app/api/admin/products/[id]/kit/route";
import * as photos from "@/app/api/admin/products/[id]/photos/route";
import * as login from "@/app/api/admin/login/route";
import * as logout from "@/app/api/admin/logout/route";
import * as team from "@/app/api/admin/staff/route";
import * as teamMember from "@/app/api/admin/staff/[id]/route";
import * as settingsRoute from "@/app/api/admin/settings/route";
import { book, configure, db, makeCostume, makeCustomer, makeOwner, pickupBooking, resetDb } from "./helpers";

const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
const OWNER_ID = 810000001;
const STAFF_ID = 810000002;

function initData(userId: number, token = ADMIN_TOKEN) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "T" }) });
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(token).digest()).update(dcs).digest("hex"));
  return p.toString();
}
const req = (path: string, userId: number | null, init: RequestInit = {}) =>
  new Request(`http://localhost${path}`, {
    ...init,
    headers: { ...(userId ? { authorization: `tma ${initData(userId)}` } : {}), ...(init.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) },
  });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

class MemoryStorage implements ObjectStorage {
  keys: string[] = [];
  async put(key: string) {
    this.keys.push(key);
  }
}

const saved = { token: process.env.TELEGRAM_ADMIN_BOT_TOKEN, owner: process.env.OWNER_TELEGRAM_ID };
afterEach(() => {
  process.env.TELEGRAM_ADMIN_BOT_TOKEN = saved.token;
  process.env.OWNER_TELEGRAM_ID = saved.owner;
  if (saved.token === undefined) delete process.env.TELEGRAM_ADMIN_BOT_TOKEN;
  if (saved.owner === undefined) delete process.env.OWNER_TELEGRAM_ID;
  setStorageOverride(undefined);
});

describe("owner / staff panel (stage 6B)", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = ADMIN_TOKEN;
    process.env.OWNER_TELEGRAM_ID = String(OWNER_ID);
  });

  async function staffMember() {
    const owner = await makeOwner();
    const acc = await createStaffAccount(owner, { name: "Ірина", role: "STAFF" });
    await loginStaff(BigInt(STAFF_ID), acc.login, acc.password!);
    return owner;
  }

  it("access: owner (from OWNER_TELEGRAM_ID) and logged-in staff; strangers and client-bot signatures are refused", async () => {
    await staffMember();
    const owner = await (await me.GET(req("/api/admin/me", OWNER_ID))).json();
    expect(owner.can).toEqual({ bookings: true, catalog: true, finance: true, settings: true, staff: true, customers: true, broadcasts: true });
    expect(owner).toMatchObject({ ownerBootstrap: true, staff: { role: "OWNER" } });
    const staff = await (await me.GET(req("/api/admin/me", STAFF_ID))).json();
    expect(staff.can).toEqual({ bookings: true, catalog: false, finance: false, settings: false, staff: false, customers: false, broadcasts: false });
    expect(staff).toMatchObject({ ownerBootstrap: false, staff: { role: "STAFF", name: "Ірина" } });
    expect(staff.staff.login).toMatch(/^[a-z0-9]+$/);
    expect((await me.GET(req("/api/admin/me", 999))).status).toBe(403);
    expect((await me.GET(req("/api/admin/me", null))).status).toBe(401);
    const clientSigned = new Request("http://localhost/api/admin/me", { headers: { authorization: `tma ${initData(OWNER_ID, "111:client-token-abc")}` } });
    expect((await me.GET(clientSigned)).status).toBe(401);
    expect(await db().auditLog.count({ where: { action: "auth.staff_denied" } })).toBe(1);
  });

  it("owner creates a costume with sizes, kit, units and photos; staff cannot edit the catalog", async () => {
    const owner = await staffMember();
    await configure(owner);
    const body = {
      sku: "DINO-01", slug: "dino-01", name: { uk: "Надувний динозавр" }, isInflatable: true, dayPrice: 80_000, deposit: 200_000,
      variants: [{ sizeLabel: "Дорослий" }, { sizeLabel: "Дитячий" }],
    };
    expect((await products.POST(req("/api/admin/products", STAFF_ID, { method: "POST", body: JSON.stringify(body) }))).status).toBe(403);
    const created = await products.POST(req("/api/admin/products", OWNER_ID, { method: "POST", body: JSON.stringify(body) }));
    expect(created.status).toBe(201);
    const { product: p } = (await created.json()) as { product: { id: string; variants: Array<{ id: string }> } };
    expect((await products.POST(req("/api/admin/products", OWNER_ID, { method: "POST", body: JSON.stringify(body) }))).status).toBe(409);

    const u = await units.POST(req("/x", OWNER_ID, { method: "POST", body: JSON.stringify({ variantId: p.variants[0]!.id, count: 2, prefix: "DIN", techOk: true }) }), ctx(p.id));
    expect((await u.json()).created).toEqual(["DIN-001", "DIN-002"]);
    expect((await units.POST(req("/x", STAFF_ID, { method: "POST", body: JSON.stringify({ variantId: p.variants[0]!.id, count: 1, prefix: "DIN" }) }), ctx(p.id))).status).toBe(403);

    await kit.PUT(req("/x", OWNER_ID, { method: "PUT", body: JSON.stringify({ items: [{ name: { uk: "Костюм" } }, { name: { uk: "Вентилятор" } }, { name: { uk: "Сумка" }, isRequired: false }] }) }), ctx(p.id));
    const patched = await product.PATCH(req("/x", OWNER_ID, { method: "PATCH", body: JSON.stringify({ status: "PUBLISHED", dayPrice: 90_000 }) }), ctx(p.id));
    expect(patched.status).toBe(200);

    // Photos: honest error without storage, upload with storage, order + cover.
    const form = () => {
      const f = new FormData();
      f.set("file", new File([new Uint8Array([0xff, 0xd8, 0xff])], "a.jpg", { type: "image/jpeg" }));
      return f;
    };
    setStorageOverride(null);
    expect((await photos.POST(req("/x", OWNER_ID, { method: "POST", body: form() }), ctx(p.id))).status).toBe(503);
    const storage = new MemoryStorage();
    setStorageOverride(storage);
    for (let i = 0; i < 2; i++) expect((await photos.POST(req("/x", OWNER_ID, { method: "POST", body: form() }), ctx(p.id))).status).toBe(201);
    expect(storage.keys.every((k) => k.startsWith(`products/${p.id}/`))).toBe(true);
    const full = (await (await product.GET(req("/x", OWNER_ID), ctx(p.id))).json()) as { product: { dayPrice: number; status: string; kitComponents: unknown[]; units: unknown[]; photos: Array<{ id: string; isCover: boolean }> } };
    expect(full.product).toMatchObject({ dayPrice: 90_000, status: "PUBLISHED" });
    expect(full.product.kitComponents).toHaveLength(3);
    expect(full.product.units).toHaveLength(2);
    const [first, second] = full.product.photos;
    expect(first!.isCover).toBe(true);
    await photos.POST(req("/x", OWNER_ID, { method: "POST", body: JSON.stringify({ action: "cover", photoId: second!.id }) }), ctx(p.id));
    await photos.POST(req("/x", OWNER_ID, { method: "POST", body: JSON.stringify({ action: "order", photoIds: [second!.id, first!.id] }) }), ctx(p.id));
    expect((await db().productPhoto.findUniqueOrThrow({ where: { id: second!.id } })).isCover).toBe(true);
    expect((await product.GET(req("/x", STAFF_ID), ctx(p.id))).status).toBe(403);
  });

  it("orders: staff see lists and cards, money balances only with finance", async () => {
    const owner = await staffMember();
    await configure(owner);
    const created = await (await products.POST(req("/api/admin/products", OWNER_ID, {
      method: "POST", body: JSON.stringify({ sku: "GRINCH", slug: "grinch", name: { uk: "Грінч" }, dayPrice: 70_000, deposit: 150_000, variants: [{ sizeLabel: "M" }] }),
    }))).json() as { product: { id: string; variants: Array<{ id: string }> } };
    await units.POST(req("/x", OWNER_ID, { method: "POST", body: JSON.stringify({ variantId: created.product.variants[0]!.id, count: 1, prefix: "GRN" }) }), ctx(created.product.id));
    await product.PATCH(req("/x", OWNER_ID, { method: "PATCH", body: JSON.stringify({ status: "PUBLISHED" }) }), ctx(created.product.id));
    const { bookingId, number } = await book(await makeCustomer(), { ...pickupBooking(created.product.variants[0]!.id), idempotencyKey: randomUUID() });
    const list = (await (await bookings.GET(req("/api/admin/bookings?group=new", STAFF_ID))).json()) as { bookings: Array<{ number: string }> };
    expect(list.bookings.map((b) => b.number)).toEqual([number]);
    const found = (await (await bookings.GET(req(`/api/admin/bookings?q=GRN-001`, STAFF_ID))).json()) as { bookings: unknown[] };
    expect(found.bookings).toHaveLength(1);
    const staffCard = await (await booking.GET(req("/x", STAFF_ID), ctx(bookingId))).json();
    expect(staffCard.booking.number).toBe(number);
    expect(staffCard.balances).toBeNull();
    const ownerCard = await (await booking.GET(req("/x", OWNER_ID), ctx(bookingId))).json();
    expect(ownerCard.balances).toMatchObject({ charged: 140_000, netPaid: 0 });
  });
  const post = (path: string, userId: number, body: unknown) => req(path, userId, { method: "POST", body: JSON.stringify(body) });

  it("login in the panel: unknown Telegram → login form; wrong password counted, 5 → locked; logout asks again", async () => {
    const owner = await makeOwner();
    const acc = await createStaffAccount(owner, { name: "Олег Петренко", role: "STAFF", permissions: ["finance"] });
    const WORKER = 810000010;
    expect((await me.GET(req("/api/admin/me", WORKER))).status).toBe(403); // → LoginForm in the UI
    const bad = await login.POST(post("/api/admin/login", WORKER, { login: acc.login, password: "wrong-pass" }));
    expect(bad.status).toBe(401);
    expect((await login.POST(post("/api/admin/login", WORKER, { login: acc.login, password: acc.password }))).status).toBe(200);
    const meNow = await (await me.GET(req("/api/admin/me", WORKER))).json();
    expect(meNow).toMatchObject({ staff: { name: "Олег Петренко", login: acc.login, permissions: ["finance"] }, can: { finance: true, catalog: false } });
    // Not signed by the admin bot → refused before the password is checked.
    const forged = new Request("http://localhost/api/admin/login", {
      method: "POST", headers: { "content-type": "application/json", authorization: `tma ${initData(WORKER, "111:client-token-abc")}` },
      body: JSON.stringify({ login: acc.login, password: acc.password }),
    });
    expect((await login.POST(forged)).status).toBe(401);

    expect(await (await logout.POST(post("/api/admin/logout", WORKER, {}))).json()).toEqual({ ok: true });
    expect((await me.GET(req("/api/admin/me", WORKER))).status).toBe(403);
    // The bootstrap owner (OWNER_TELEGRAM_ID) cannot be logged out — it would be re-created anyway.
    await me.GET(req("/api/admin/me", OWNER_ID));
    expect(await (await logout.POST(post("/api/admin/logout", OWNER_ID, {}))).json()).toMatchObject({ ok: false });

    const OTHER = 810000011;
    for (let i = 0; i < 5; i++) await login.POST(post("/api/admin/login", OTHER, { login: acc.login, password: "nope-nope" }));
    const locked = await login.POST(post("/api/admin/login", OTHER, { login: acc.login, password: acc.password }));
    expect(locked.status).toBe(401);
    expect((await locked.json()).error.details).toMatchObject({ reason: "locked" });
  });

  it("team: owner adds a worker (password shown once), resets the password, deactivates; staff cannot manage the team", async () => {
    await makeOwner();
    await me.GET(req("/api/admin/me", OWNER_ID));
    const created = await team.POST(post("/api/admin/staff", OWNER_ID, { name: "Марія Коваль", role: "STAFF" }));
    expect(created.status).toBe(201);
    const creds = (await created.json()) as { staffId: string; login: string; password: string };
    expect(creds.login).toMatch(/^mariia|^mariya|^maria/);
    const WORKER = 810000020;
    expect((await login.POST(post("/api/admin/login", WORKER, { login: creds.login, password: creds.password }))).status).toBe(200);

    expect((await team.GET(req("/api/admin/staff", WORKER))).status).toBe(403);
    expect((await team.POST(post("/api/admin/staff", WORKER, { name: "Хтось", role: "OWNER" }))).status).toBe(403);
    const list = (await (await team.GET(req("/api/admin/staff", OWNER_ID))).json()) as { staff: Array<Record<string, unknown>> };
    const row = list.staff.find((x) => x.login === creds.login)!;
    expect(row).toMatchObject({ name: "Марія Коваль", role: "STAFF", isActive: true, linked: true, isSelf: false });
    expect(JSON.stringify(list)).not.toContain("passwordHash");

    const reset = (await (await teamMember.POST(post("/x", OWNER_ID, { action: "reset" }), ctx(row.id as string))).json()) as { password: string };
    expect(reset.password).not.toBe(creds.password);
    expect((await me.GET(req("/api/admin/me", WORKER))).status).toBe(403); // must log in again
    expect((await login.POST(post("/api/admin/login", WORKER, { login: creds.login, password: reset.password }))).status).toBe(200);
    await teamMember.POST(post("/x", OWNER_ID, { action: "deactivate" }), ctx(row.id as string));
    expect((await me.GET(req("/api/admin/me", WORKER))).status).toBe(403);
    expect((await login.POST(post("/api/admin/login", WORKER, { login: creds.login, password: reset.password }))).status).toBe(401);
  });

  it("team: only the owner deletes a person for good (D-068); history stays, the login is freed", async () => {
    await me.GET(req("/api/admin/me", OWNER_ID));
    const createAndLogin = async (tgId: number, body: Record<string, unknown>) => {
      const creds = (await (await team.POST(post("/api/admin/staff", OWNER_ID, body))).json()) as { staffId: string; login: string; password: string };
      expect((await login.POST(post("/api/admin/login", tgId, { login: creds.login, password: creds.password }))).status).toBe(200);
      return creds;
    };
    const WORKER = 810000030;
    const MANAGER = 810000031;
    const CO_OWNER = 810000032;
    const maria = await createAndLogin(WORKER, { name: "Марія Коваль", role: "STAFF" });
    // A worker the owner allowed to manage the team still cannot delete anyone: owner only.
    await createAndLogin(MANAGER, { name: "Адміністратор", role: "STAFF", permissions: ["staff.manage"] });
    await createAndLogin(CO_OWNER, { name: "Співвласник", role: "OWNER" });

    type Row = { id: string; name: string; login: string | null; isSelf: boolean; canDelete: boolean };
    const listOf = async (tgId: number) => ((await (await team.GET(req("/api/admin/staff", tgId))).json()) as { staff: Row[] }).staff;
    const ownerView = await listOf(OWNER_ID);
    const mainOwner = ownerView.find((r) => r.isSelf)!;
    expect(ownerView.find((r) => r.id === maria.staffId)).toMatchObject({ canDelete: true });
    expect(mainOwner.canDelete).toBe(false);
    expect((await listOf(MANAGER)).every((r) => !r.canDelete)).toBe(true);
    expect((await listOf(CO_OWNER)).find((r) => r.id === mainOwner.id)!.canDelete).toBe(false);

    const del = (tgId: number, id: string) => teamMember.POST(post("/x", tgId, { action: "delete" }), ctx(id));
    expect((await del(MANAGER, maria.staffId)).status).toBe(403);
    expect(await db().auditLog.count({ where: { action: "staff.delete", success: false } })).toBe(1);
    expect((await del(OWNER_ID, mainOwner.id)).status).toBe(409); // not themselves
    const mainByCoOwner = await del(CO_OWNER, mainOwner.id);
    expect(mainByCoOwner.status).toBe(409);
    expect((await mainByCoOwner.json()).error.details).toMatchObject({ reason: "main_owner" });

    const res = await del(OWNER_ID, maria.staffId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ alreadyDeleted: false });
    // Access ends at once: the panel refuses her Telegram, the old login no longer works.
    expect((await me.GET(req("/api/admin/me", WORKER))).status).toBe(403);
    expect((await login.POST(post("/api/admin/login", WORKER, { login: maria.login, password: maria.password }))).status).toBe(401);
    expect((await listOf(OWNER_ID)).some((r) => r.id === maria.staffId)).toBe(false);
    // The row stays for history: the name is kept, her past actions still point to it.
    const row = await db().staffUser.findUniqueOrThrow({ where: { id: maria.staffId } });
    expect(row).toMatchObject({ name: "Марія Коваль", isActive: false, telegramId: null, login: null, passwordHash: null, permissions: [] });
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(await db().auditLog.count({ where: { action: "auth.staff_login", actorId: maria.staffId } })).toBe(1);
    const logged = await db().auditLog.findFirstOrThrow({ where: { action: "staff.delete", success: true } });
    expect(logged.data).toMatchObject({ name: "Марія Коваль", login: maria.login, role: "STAFF" });

    // Repeating is harmless; a deleted person is not revived by «new password» or «switch off».
    expect(await (await del(OWNER_ID, maria.staffId)).json()).toEqual({ alreadyDeleted: true });
    expect(await db().auditLog.count({ where: { action: "staff.delete", success: true } })).toBe(1);
    expect((await teamMember.POST(post("/x", OWNER_ID, { action: "reset" }), ctx(maria.staffId))).status).toBe(404);
    expect((await teamMember.POST(post("/x", OWNER_ID, { action: "deactivate" }), ctx(maria.staffId))).status).toBe(404);
    // The database itself refuses to switch a deleted account back on.
    await expect(db().staffUser.update({ where: { id: maria.staffId }, data: { isActive: true } })).rejects.toThrow();
    // The login is free again: a new account with the same name gets it.
    const again = (await (await team.POST(post("/api/admin/staff", OWNER_ID, { name: "Марія Коваль", role: "STAFF" }))).json()) as { login: string };
    expect(again.login).toBe(maria.login);
  });

  it("settings: owner changes reminders (24/12/8/4/2 only) and rules; staff cannot read or change business settings", async () => {
    await staffMember();
    const patch = (userId: number, body: unknown) => settingsRoute.PATCH(req("/api/admin/settings", userId, { method: "PATCH", body: JSON.stringify(body) }));
    expect((await settingsRoute.GET(req("/api/admin/settings", STAFF_ID))).status).toBe(403);
    expect((await patch(STAFF_ID, { notifications: { returnReminderHours: [2] } })).status).toBe(403);
    expect((await patch(OWNER_ID, { notifications: { returnReminderHours: [5] } })).status).toBe(400);
    expect((await patch(OWNER_ID, { notifications: { returnReminderHours: [2, 24, 12] }, rental: { minRentalHours: 24 } })).status).toBe(200);
    const got = (await (await settingsRoute.GET(req("/api/admin/settings", OWNER_ID))).json()) as { settings: { notifications: { returnReminderHours: number[] }; rental: { minRentalHours: number } } };
    expect(got.settings.notifications.returnReminderHours).toEqual([24, 12, 2]);
    expect(got.settings.rental.minRentalHours).toBe(24);
  });

  it("order actions in the panel: payment (idempotent), statuses by the transition table, finance-only refunds, cancel", async () => {
    const owner = await staffMember();
    await configure(owner, { notifications: { returnReminderHours: [24, 4, 2] } });
    const variantId = (await makeCostume(owner, { units: 2 })).variant();
    const one = await book(await makeCustomer(), { ...pickupBooking(variantId), idempotencyKey: randomUUID() });
    const two = await book(await makeCustomer(), { ...pickupBooking(variantId), idempotencyKey: randomUUID() });
    const act = (userId: number, id: string, body: unknown) => booking.POST(post("/x", userId, body), ctx(id));

    const card = await (await booking.GET(req("/x", STAFF_ID), ctx(one.bookingId))).json();
    expect(card.actions).toMatchObject({ canCancel: true, money: true, finance: false, waybill: false, pickupAddress: true });
    expect(card.actions.transitions).toContain("PREPARING");
    expect(card.reminders.hours).toEqual([24, 4, 2]);
    expect(card.notifications.map((n: { templateKey: string }) => n.templateKey)).toContain("booking.confirmed");

    // Staff records the rent payment; a double tap with the same key creates one ledger entry.
    const pay = { type: "payment", amount: 50_000, method: "CASH", idempotencyKey: "pay-key-0001" };
    expect((await act(STAFF_ID, one.bookingId, pay)).status).toBe(200);
    expect((await act(STAFF_ID, one.bookingId, pay)).status).toBe(200);
    expect(await db().ledgerEntry.count({ where: { bookingId: one.bookingId, type: "PAYMENT" } })).toBe(1);
    expect((await act(STAFF_ID, one.bookingId, { type: "deposit", amount: 10_000, method: "CASH", idempotencyKey: "dep-key-0001" })).status).toBe(200);
    // Refunding / withholding a deposit needs the finance permission.
    expect((await act(STAFF_ID, one.bookingId, { type: "depositRefund", amount: 10_000, method: "CASH", idempotencyKey: "ref-key-0001" })).status).toBe(403);

    // Status by the transition table; skipping steps is refused.
    expect((await act(STAFF_ID, one.bookingId, { type: "status", to: "RETURNED" })).status).toBe(409);
    const prep = await (await act(STAFF_ID, one.bookingId, { type: "status", to: "PREPARING" })).json();
    expect(prep.booking.status).toBe("PREPARING");
    expect(prep.actions.canCancel).toBe(true); // a manager may still cancel; the customer no longer can online
    expect(await db().bookingStatusHistory.count({ where: { bookingId: one.bookingId, toStatus: "PREPARING" } })).toBe(1);

    // Cancel: units are released, the customer is notified.
    const cancelled = await (await act(STAFF_ID, two.bookingId, { type: "cancel", reason: "Клієнт передумав" })).json();
    expect(cancelled.booking.status).toBe("CANCELLED");
    expect(cancelled.actions).toMatchObject({ canCancel: false, transitions: [] });
    expect(await db().unitAllocation.count({ where: { bookingItemUnit: { bookingItem: { bookingId: two.bookingId } }, active: true } })).toBe(0);
    expect(await db().notification.count({ where: { bookingId: two.bookingId, templateKey: "booking.cancelled" } })).toBe(1);

    // Owner (finance) sees balances and may refund the deposit.
    const ownerCard = await (await booking.GET(req("/x", OWNER_ID), ctx(one.bookingId))).json();
    expect(ownerCard.balances).toMatchObject({ netPaid: 50_000, depositHeld: 10_000 });
    expect((await act(OWNER_ID, one.bookingId, { type: "depositRefund", amount: 10_000, method: "CASH", idempotencyKey: "ref-key-0002" })).status).toBe(200);
    expect((await act(OWNER_ID, one.bookingId, { type: "payment", amount: -5, method: "CASH", idempotencyKey: "bad-key-0001" })).status).toBe(400);
  });
});
