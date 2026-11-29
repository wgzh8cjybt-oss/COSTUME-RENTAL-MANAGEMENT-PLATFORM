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
import { book, configure, db, makeCustomer, makeOwner, pickupBooking, resetDb } from "./helpers";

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
    await loginStaff(BigInt(STAFF_ID), acc.login, acc.password);
    return owner;
  }

  it("access: owner (from OWNER_TELEGRAM_ID) and logged-in staff; strangers and client-bot signatures are refused", async () => {
    await staffMember();
    const owner = await (await me.GET(req("/api/admin/me", OWNER_ID))).json();
    expect(owner.can).toEqual({ bookings: true, catalog: true, finance: true, settings: true });
    const staff = await (await me.GET(req("/api/admin/me", STAFF_ID))).json();
    expect(staff.can).toEqual({ bookings: true, catalog: false, finance: false, settings: false });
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
});
