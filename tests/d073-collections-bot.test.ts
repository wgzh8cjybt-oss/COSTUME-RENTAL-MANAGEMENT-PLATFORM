import { createHmac } from "node:crypto";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processClientUpdate } from "@/bots/client/handler";
import * as media from "@/app/api/media/[...key]/route";
import * as adminCollections from "@/app/api/admin/collections/route";
import * as adminCollection from "@/app/api/admin/collections/[id]/route";
import * as storefrontCollections from "@/app/api/storefront/collections/route";
import { setStorageOverride, type ObjectStorage, type StoredObject } from "@/server/integrations/storage";
import { TelegramBotApi, type TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import { updateProduct } from "@/server/services/catalog";
import { registerProductPhoto } from "@/server/services/media";
import { book, configure, db, hoursAfter, makeCostume, makeCustomer, makeOwner, NOW, pickupBooking, resetDb } from "./helpers";

/**
 * Client catalog «Підбірки» and «✨ Новинки» in the client bot (D-073, owner 01.12.2026: «Mini App + кнопка в
 * чате», «Подборки»).
 */

class MemoryStorage implements ObjectStorage {
  objects = new Map<string, { bytes: Uint8Array; type: string }>();
  async put(key: string, bytes: Uint8Array, type: string) {
    this.objects.set(key, { bytes, type });
  }
  async get(key: string): Promise<StoredObject | null> {
    const o = this.objects.get(key);
    return o ? { body: o.bytes, contentType: o.type, size: o.bytes.byteLength } : null;
  }
}

const ADMIN_TOKEN = "654321:ADMIN-test-token-xyz";
const OWNER_ID = 830000001;
function initData(userId: number) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "T" }) });
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  p.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(ADMIN_TOKEN).digest()).update(dcs).digest("hex"));
  return p.toString();
}
const adminReq = (path: string, init: RequestInit = {}) =>
  new Request(`http://localhost${path}`, { ...init, headers: { authorization: `tma ${initData(OWNER_ID)}`, ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}) } });

type Card = { slug: string };
type Collection = { key: string; kind: string; name: unknown; emoji: string | null; products: Card[] };
const collections = async () => ((await (await storefrontCollections.GET()).json()) as { collections: Collection[] }).collections;

const ENV = ["APP_BASE_URL", "TELEGRAM_ADMIN_BOT_TOKEN", "OWNER_TELEGRAM_ID"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setStorageOverride(undefined);
});

async function publishedCostume(owner: Awaited<ReturnType<typeof makeOwner>>, opts: { publishedAt?: Date; recommended?: boolean } = {}) {
  const c = await makeCostume(owner);
  await db().product.update({ where: { id: c.product.id }, data: { publishedAt: opts.publishedAt ?? NOW, isRecommended: opts.recommended ?? false } });
  return c;
}

describe("catalog collections (D-073)", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = ADMIN_TOKEN;
    process.env.OWNER_TELEGRAM_ID = String(OWNER_ID);
  });

  it("automatic ones are honest: recommended when ticked, new only when not everything is new, popular only from real bookings", async () => {
    const owner = await makeOwner();
    await configure(owner);
    expect(await collections()).toEqual([]); // empty catalog
    const old = [];
    for (let i = 0; i < 3; i++) old.push(await publishedCostume(owner, { publishedAt: new Date("2026-09-01T10:00:00Z") }));
    const fresh = await publishedCostume(owner, { publishedAt: new Date(), recommended: true });
    let list = await collections();
    expect(list.map((c) => c.kind)).toEqual(["RECOMMENDED", "NEW"]);
    expect(list[1]!.products.map((p) => p.slug)).toEqual([fresh.product.slug]);

    // Popular appears once two costumes were actually booked; cancelled bookings do not count.
    const customer = await makeCustomer();
    await book(customer, pickupBooking(old[0]!.variant()));
    list = await collections();
    expect(list.some((c) => c.kind === "POPULAR")).toBe(false);
    await book(customer, pickupBooking(old[1]!.variant(), { pickupAt: "2026-12-14T10:00", returnAt: "2026-12-15T10:00" }));
    list = await collections();
    expect(list.find((c) => c.kind === "POPULAR")!.products).toHaveLength(2);
    void hoursAfter;

    // A draft never shows; the first publication sets the «новинка» date, taking it off and back keeps it.
    const draft = await makeCostume(owner);
    await db().product.update({ where: { id: draft.product.id }, data: { status: "DRAFT", publishedAt: null } });
    await updateProduct(owner, { productId: draft.product.id, patch: { status: "PUBLISHED" } });
    const first = (await db().product.findUniqueOrThrow({ where: { id: draft.product.id } })).publishedAt!;
    await updateProduct(owner, { productId: draft.product.id, patch: { status: "DRAFT" } });
    await updateProduct(owner, { productId: draft.product.id, patch: { status: "PUBLISHED" } });
    expect((await db().product.findUniqueOrThrow({ where: { id: draft.product.id } })).publishedAt).toEqual(first);
  });

  it("«✨ Новинки» stays hidden while every costume is new, also when there are more than the carousel holds (D-076)", async () => {
    const owner = await makeOwner();
    await configure(owner);
    for (let i = 0; i < 13; i++) await publishedCostume(owner, { publishedAt: new Date() });
    expect((await collections()).some((c) => c.kind === "NEW")).toBe(false); // 13 new of 13: the catalog already shows them
    await publishedCostume(owner, { publishedAt: new Date("2026-09-01T10:00:00Z") });
    expect((await collections()).find((c) => c.kind === "NEW")!.products).toHaveLength(12);
  });

  it("the owner makes «🎄 Новий рік», fills and orders it; customers see only published costumes, hidden ones disappear", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const a = await publishedCostume(owner);
    const b = await publishedCostume(owner);
    const draft = await makeCostume(owner);
    await db().product.update({ where: { id: draft.product.id }, data: { status: "DRAFT" } });

    const created = await adminCollections.POST(adminReq("/x", { method: "POST", body: JSON.stringify({ name: "Новий рік", emoji: "🎄" }) }));
    expect(created.status).toBe(201);
    const { collection } = (await created.json()) as { collection: { id: string; slug: string } };
    expect(collection.slug).toBe("novyi-rik");
    const patch = (body: unknown) => adminCollection.PATCH(adminReq("/x", { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: collection.id }) });
    expect((await patch({ productIds: [b.product.id, draft.product.id, a.product.id] })).status).toBe(200);

    let own = (await collections()).find((c) => c.kind === "OWN")!;
    expect(own).toMatchObject({ key: "c:novyi-rik", emoji: "🎄", name: { uk: "Новий рік" } });
    expect(own.products.map((p) => p.slug)).toEqual([b.product.slug, a.product.slug]); // the owner's order, no draft

    // Second collection goes after the first; the owner can swap them.
    const second = (await (await adminCollections.POST(adminReq("/x", { method: "POST", body: JSON.stringify({ name: "Хелловін", emoji: "🎃" }) }))).json()) as { collection: { id: string } };
    await adminCollection.PATCH(adminReq("/x", { method: "PATCH", body: JSON.stringify({ productIds: [a.product.id] }) }), { params: Promise.resolve({ id: second.collection.id }) });
    expect((await collections()).filter((c) => c.kind === "OWN").map((c) => c.emoji)).toEqual(["🎄", "🎃"]);
    expect((await adminCollections.POST(adminReq("/x", { method: "POST", body: JSON.stringify({ action: "order", ids: [second.collection.id, collection.id] }) }))).status).toBe(200);
    expect((await collections()).filter((c) => c.kind === "OWN").map((c) => c.emoji)).toEqual(["🎃", "🎄"]);

    await patch({ isActive: false });
    own = (await collections()).find((c) => c.key === "c:novyi-rik")!;
    expect(own).toBeUndefined();
    const panel = (await (await adminCollections.GET(adminReq("/x"))).json()) as { collections: Array<{ id: string; isActive: boolean; productIds: string[] }> };
    expect(panel.collections.find((c) => c.id === collection.id)).toMatchObject({ isActive: false, productIds: [b.product.id, draft.product.id, a.product.id] });
    expect(await db().auditLog.count({ where: { action: { startsWith: "collection." } } })).toBeGreaterThanOrEqual(5);
  });
});

describe("«✨ Новинки» in the client bot (D-073)", () => {
  let updateId = 50_000;
  const from = { id: 900300400, first_name: "Олег", language_code: "uk" };
  const press = (data: string): TelegramUpdate => ({
    update_id: updateId++,
    callback_query: { id: `cb${updateId}`, from, data, message: { message_id: 1, chat: { id: from.id, type: "private" } } },
  });
  function fakeTelegram(failPhotos = false) {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const api = new TelegramBotApi("123456:TEST-token-abcdef", async (url, init) => {
      const call = { method: url.split("/").pop()!, body: JSON.parse(String(init.body)) as Record<string, unknown> };
      calls.push(call);
      if (failPhotos && call.method === "sendPhoto") {
        return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: wrong file identifier/HTTP URL specified" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    });
    return { api, calls };
  }

  beforeEach(async () => {
    await resetDb();
    process.env.APP_BASE_URL = "https://app.example.test";
  });

  it("nothing published yet: an honest «наповнюємо»; then the newest costumes as photo cards with a Mini App button", async () => {
    const storage = new MemoryStorage();
    setStorageOverride(storage);
    let tg = fakeTelegram();
    await processClientUpdate(press("new"), tg.api);
    expect(tg.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text)).join(" ")).toContain("наповнюємо");

    const owner = await makeOwner();
    await configure(owner);
    const older = await publishedCostume(owner, { publishedAt: new Date("2026-11-01T10:00:00Z") });
    const newer = await publishedCostume(owner, { publishedAt: new Date("2026-11-20T10:00:00Z") });
    await updateProduct(owner, { productId: newer.product.id, patch: { salePrice: 300_000 } });
    await storage.put(`products/${newer.product.id}/00000000-0000-4000-8000-000000000001.jpg`, new Uint8Array([1]), "image/jpeg");
    await registerProductPhoto(owner, {
      productId: newer.product.id,
      asset: { storageKey: `products/${newer.product.id}/00000000-0000-4000-8000-000000000001.jpg`, mimeType: "image/jpeg", sizeBytes: 1 },
    });

    tg = fakeTelegram();
    await processClientUpdate(press("new"), tg.api);
    const photo = tg.calls.find((c) => c.method === "sendPhoto")!;
    expect(String(photo.body.photo)).toBe(`https://app.example.test/api/media/tg/products/${newer.product.id}/00000000-0000-4000-8000-000000000001.jpg.jpg`);
    expect(String(photo.body.caption)).toMatch(/купити — 3\s000 ₴/);
    expect(JSON.stringify(photo.body.reply_markup)).toContain(`https://app.example.test/costume/${newer.product.slug}`);
    // Newest first; a costume without a photo is a text card; the catalog button closes the list.
    const texts = tg.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(texts[0]).toContain("Нове в каталозі");
    expect(texts.some((t) => t.includes("Костюм") && !t.includes("Нове"))).toBe(true);
    expect(tg.calls.findIndex((c) => c.method === "sendPhoto")).toBeLessThan(tg.calls.findIndex((c, i) => i > 1 && c.method === "sendMessage" && String(c.body.text).includes(String((older.product.name as { uk: string }).uk))));
    expect(JSON.stringify(tg.calls.at(-1)!.body.reply_markup)).toContain("https://app.example.test/");

    // Telegram cannot fetch the photo → the same card as text, the costume is not lost.
    tg = fakeTelegram(true);
    await processClientUpdate(press("new"), tg.api);
    expect(tg.calls.filter((c) => c.method === "sendMessage").some((c) => /купити — 3\s000 ₴/.test(String(c.body.text)))).toBe(true);
    // /new does the same; /catalog shows the greeting with the catalog button.
    tg = fakeTelegram();
    await processClientUpdate({ update_id: updateId++, message: { message_id: 2, from, chat: { id: from.id, type: "private" }, text: "/new" } }, tg.api);
    expect(tg.calls.some((c) => c.method === "sendPhoto")).toBe(true);
  });

  it("photos for Telegram are JPEG on the light background, also when the catalog photo is a transparent WebP", async () => {
    const storage = new MemoryStorage();
    setStorageOverride(storage);
    const webp = await sharp({ create: { width: 40, height: 60, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).webp().toBuffer();
    const key = "products/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.webp";
    await storage.put(key, new Uint8Array(webp), "image/webp");
    const res = await media.GET(new Request("http://localhost/x"), { params: Promise.resolve({ key: ["tg", ...key.split("/").slice(0, -1), `${key.split("/").pop()}.jpg`] }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    const img = sharp(Buffer.from(await res.arrayBuffer()));
    expect((await img.metadata()).format).toBe("jpeg");
    const { data } = await img.raw().toBuffer({ resolveWithObject: true });
    // Transparent → the light background (#f4f1fb, ± JPEG rounding).
    [0xf4, 0xf1, 0xfb].forEach((v, i) => expect(Math.abs(data[i]! - v)).toBeLessThanOrEqual(3));
    // Anything else under tg/ is not served.
    expect((await media.GET(new Request("http://localhost/x"), { params: Promise.resolve({ key: ["tg", "etc", "passwd.jpg"] }) })).status).toBe(404);
  });
});
