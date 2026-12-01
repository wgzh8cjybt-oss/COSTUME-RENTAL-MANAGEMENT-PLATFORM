import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getPrisma } from "@/server/db/client";
import { isUniqueViolation, withTransaction, type Tx } from "@/server/db/tx";
import { SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { getStorage, type ObjectStorage } from "@/server/integrations/storage";
import { parseInput } from "@/server/validation";
import { audit } from "./audit";
import { quantityPricesInput, updateProduct } from "./catalog";
import { createUnit } from "./inventory";
import { registerPhotoInTx } from "./media";
import { getSettings, updateSettings } from "./settings";

/**
 * The owner's own costumes (D-071): the 35 photos the owner sent in the chat on 30.11.2026, shipped with
 * the app in `assets/starter-catalog`. 33 of them show 27 costumes (some costumes have 2–3 photos); two
 * are adverts (a «Вечірка 90-х» poster and a post with prices), not catalog photos. Each costume becomes
 * a DRAFT with its photos (queued for background removal like any upload), a name and an SKU in the
 * format of the «i» hint. Prices, deposit, units and sizes are left to the owner (owner 30.11: «цены
 * укажем через админ-панель, экземпляры выставим сами»): a draft without a price cannot be published.
 * Names and colours are read from the photos — the owner can rename anything.
 * Batch 1: the 12 photos used first (D-071); batch 2 (01.12, owner: «я тебе скидывал 35 фотографий»):
 * the other costumes, more photos of two batch-1 costumes and two starter collections (D-073).
 */
type StarterCostume = {
  n: number; batch: 1 | 2; sku: string; name: string; color: string | null; inflatable: boolean;
  /** The first one is the cover. */
  files: string[];
};

export const STARTER_COSTUMES: readonly StarterCostume[] = [
  { n: 1, batch: 1, sku: "ADL-SHEIKH-01", name: "Арабський шейх (біла кандура)", color: "білий", inflatable: false, files: ["costume-01.jpg", "adl-sheikh-01-2.jpg"] },
  { n: 2, batch: 1, sku: "ADL-SHEIKH-02", name: "Арабський шейх (кандура із золотим кантом)", color: "білий", inflatable: false, files: ["costume-02.jpg"] },
  { n: 3, batch: 1, sku: "ADL-SNOWMAIDEN-01", name: "Снігуронька", color: "синій", inflatable: false, files: ["costume-03.jpg"] },
  { n: 4, batch: 1, sku: "INF-RACCOON-01", name: "Надувний єнот", color: "сірий", inflatable: true, files: ["costume-04.jpg"] },
  { n: 5, batch: 1, sku: "ADL-RETRO80-01", name: "Спортивний костюм 80-х (бузковий)", color: "бузковий", inflatable: false, files: ["costume-05.jpg"] },
  { n: 6, batch: 1, sku: "INF-FROG-01", name: "Надувна жаба", color: "зелений", inflatable: true, files: ["costume-06.jpg"] },
  { n: 7, batch: 1, sku: "ADL-RETRO80-02", name: "Спортивний костюм 80-х (яскравий принт)", color: "різнокольоровий", inflatable: false, files: ["costume-07.jpg"] },
  { n: 8, batch: 1, sku: "INF-POLARBEAR-01", name: "Надувний білий ведмідь", color: "білий", inflatable: true, files: ["costume-08.jpg"] },
  { n: 9, batch: 1, sku: "INF-TREX-01", name: "Надувний динозавр T-Rex", color: null, inflatable: true, files: ["costume-09.jpg"] },
  { n: 10, batch: 1, sku: "ADL-GRINCH-01", name: "Грінч", color: "зелений", inflatable: false, files: ["costume-10.jpg", "adl-grinch-01-2.jpg", "adl-grinch-01-3.jpg"] },
  { n: 11, batch: 1, sku: "ADL-SANTA-01", name: "Санта Клаус", color: "червоний", inflatable: false, files: ["costume-11.jpg"] },
  { n: 12, batch: 1, sku: "INF-CAT-01", name: "Надувний рудий кіт", color: "рудий", inflatable: true, files: ["costume-12.jpg"] },
  { n: 13, batch: 2, sku: "INF-KOALA-01", name: "Надувна коала", color: "сірий", inflatable: true, files: ["inf-koala-01-1.jpg"] },
  { n: 14, batch: 2, sku: "INF-HAMSTER-01", name: "Надувний хом’ячок", color: "рудий", inflatable: true, files: ["inf-hamster-01-1.jpg"] },
  { n: 15, batch: 2, sku: "INF-MOUSE-01", name: "Надувна мишка", color: "сірий", inflatable: true, files: ["inf-mouse-01-1.jpg"] },
  { n: 16, batch: 2, sku: "ADL-ELF-01", name: "Ельф", color: "зелений", inflatable: false, files: ["adl-elf-01-1.jpg"] },
  { n: 17, batch: 2, sku: "ADL-DIDMOROZ-01", name: "Дід Мороз (червоний)", color: "червоний", inflatable: false, files: ["adl-didmoroz-01-1.jpg"] },
  { n: 18, batch: 2, sku: "ADL-DIDMOROZ-02", name: "Дід Мороз (синій)", color: "синій", inflatable: false, files: ["adl-didmoroz-02-1.jpg"] },
  { n: 19, batch: 2, sku: "ADL-GRINCH-02", name: "Грінч (хутряний, із шарфом)", color: "зелений", inflatable: false, files: ["adl-grinch-02-1.jpg"] },
  { n: 20, batch: 2, sku: "ADL-AEROBICS80-01", name: "Костюм аеробіки 80-х", color: "рожевий", inflatable: false, files: ["adl-aerobics80-01-1.jpg"] },
  { n: 21, batch: 2, sku: "ADL-RETRO80-03", name: "Спортивний костюм 80-х (синьо-рожевий)", color: "синій", inflatable: false, files: ["adl-retro80-03-1.jpg"] },
  { n: 22, batch: 2, sku: "ADL-RETRO80-04", name: "Атласний спортивний костюм 80-х (рожевий)", color: "рожевий", inflatable: false, files: ["adl-retro80-04-1.jpg", "adl-retro80-04-2.jpg"] },
  { n: 23, batch: 2, sku: "ADL-RETRO80-05", name: "Атласний спортивний костюм 80-х (блакитний)", color: "блакитний", inflatable: false, files: ["adl-retro80-05-1.jpg"] },
  { n: 24, batch: 2, sku: "ADL-RETRO80-06", name: "Атласний спортивний костюм 80-х (фіолетовий)", color: "фіолетовий", inflatable: false, files: ["adl-retro80-06-1.jpg"] },
  { n: 25, batch: 2, sku: "ADL-RETRO80-07", name: "Атласний спортивний костюм 80-х (чорний)", color: "чорний", inflatable: false, files: ["adl-retro80-07-1.jpg"] },
  { n: 26, batch: 2, sku: "ADL-RETRO80-08", name: "Спортивний костюм 80-х (неоновий леопард)", color: "різнокольоровий", inflatable: false, files: ["adl-retro80-08-1.jpg", "adl-retro80-08-2.jpg"] },
  { n: 27, batch: 2, sku: "ADL-BOMBER90-01", name: "Бомбер 90-х (яскравий принт)", color: "різнокольоровий", inflatable: false, files: ["adl-bomber90-01-1.jpg", "adl-bomber90-01-2.jpg"] },
];

/**
 * Collections made from the owner's photos (D-073). Batch 2: New Year costumes (it is December) and the
 * 90s party of the owner's own poster; batch 3 (owner 01.12: «Новий рік, стиль 90-х, стиль домашніх
 * тваринок, просто тваринки»): pets and the other animals, no costume in both. Created once, only if the
 * owner has none with that address; the owner renames, refills or hides them freely.
 */
export const STARTER_COLLECTIONS: ReadonlyArray<{ batch: 2 | 3; slug: string; name: string; emoji: string; skus: string[] }> = [
  {
    batch: 2, slug: "novyi-rik", name: "Новий рік", emoji: "🎄",
    skus: ["ADL-SANTA-01", "ADL-DIDMOROZ-01", "ADL-DIDMOROZ-02", "ADL-SNOWMAIDEN-01", "ADL-GRINCH-01", "ADL-GRINCH-02", "ADL-ELF-01"],
  },
  {
    batch: 2, slug: "vechirka-90-kh", name: "Стиль 90-х", emoji: "🕺",
    skus: [
      "ADL-RETRO80-01", "ADL-RETRO80-02", "ADL-RETRO80-03", "ADL-RETRO80-04", "ADL-RETRO80-05", "ADL-RETRO80-06", "ADL-RETRO80-07",
      "ADL-RETRO80-08", "ADL-AEROBICS80-01", "ADL-BOMBER90-01",
    ],
  },
  { batch: 3, slug: "domashni-tvarynky", name: "Домашні тваринки", emoji: "🐱", skus: ["INF-CAT-01", "INF-HAMSTER-01", "INF-MOUSE-01"] },
  { batch: 3, slug: "tvarynky", name: "Тваринки", emoji: "🐾", skus: ["INF-RACCOON-01", "INF-FROG-01", "INF-POLARBEAR-01", "INF-KOALA-01", "INF-TREX-01"] },
];

/** Batch 3 renames the 90s collection to the owner's words — only while it still has the first name. */
const STARTER_RENAMES: ReadonlyArray<{ slug: string; from: string; to: string }> = [
  { slug: "vechirka-90-kh", from: "Вечірка в стилі 90-х", to: "Стиль 90-х" },
];

const ASSETS = path.join(process.cwd(), "assets", "starter-catalog");
const MIME: Record<string, "image/jpeg" | "image/png"> = { jpg: "image/jpeg", png: "image/png" };
const STARTER_SKUS = new Set(STARTER_COSTUMES.map((c) => c.sku));

/** «Надувний динозавр T-Rex» and «надувний динозавр» are the same costume for the owner's eye. */
const normal = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function similarTo(name: string, existing: Array<{ name: string; sku: string }>) {
  const a = normal(name);
  return existing.find((e) => {
    const b = normal(e.name);
    return b.length >= 4 && (a.startsWith(b) || b.startsWith(a));
  }) ?? null;
}

/**
 * Which costumes are already in the catalog (by SKU) and which look like one the owner made by hand
 * (the owner's own costumes only: two starter ones like «Грінч» and «Грінч (хутряний…)» are different).
 */
async function starterStatus() {
  const products = await getPrisma().product.findMany({ select: { sku: true, name: true } });
  const bySku = new Set(products.map((p) => p.sku));
  const handMade = products.filter((p) => !STARTER_SKUS.has(p.sku)).map((p) => ({ sku: p.sku, name: (p.name as { uk?: string } | null)?.uk ?? "" }));
  return STARTER_COSTUMES.map((c) => {
    const similar = bySku.has(c.sku) ? null : similarTo(c.name, handMade);
    return { costume: c, exists: bySku.has(c.sku), similar: similar ? `${similar.name} (${similar.sku})` : null };
  });
}

/** The list for the panel card, with small pictures. */
export async function listStarterCatalog(actor: Actor) {
  await authorize(actor, Permission.CATALOG_MANAGE, "catalog.starter_list");
  const items = await Promise.all(
    (await starterStatus()).map(async ({ costume: c, exists, similar }) => {
      const thumb = await readFile(path.join(ASSETS, `thumb-${String(c.n).padStart(2, "0")}.jpg`)).catch(() => null);
      return {
        n: c.n, sku: c.sku, name: c.name, inflatable: c.inflatable, photos: c.files.length, exists, similar,
        thumb: thumb ? `data:image/jpeg;base64,${thumb.toString("base64")}` : null,
      };
    }),
  );
  return { items, storage: getStorage() !== null };
}

/** Claims a one-time job under a lock: true for exactly one caller, ever. */
async function claimOnce(marker: string, data: Record<string, number>): Promise<boolean> {
  return withTransaction(async (tx) => {
    const [lock] = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('starter-catalog-auto')) AS ok`;
    if (!lock?.ok || (await tx.auditLog.findFirst({ where: { action: marker }, select: { id: true } }))) return false;
    await tx.auditLog.create({ data: { actorType: "SYSTEM", action: marker, data } });
    return true;
  });
}

const MARKERS: Record<1 | 2 | 3, string> = { 1: "catalog.starter_auto", 2: "catalog.starter_auto:2", 3: "catalog.starter_auto:3" };

/**
 * Owner 01.12.2026 («сделай мне это в бот-аппе»): the worker adds the owner's costumes by itself, so nobody
 * has to press the button. Each batch runs once per database (a marker in the audit log, claimed under a
 * lock, so two workers cannot both run it and a costume the owner later removes or renames is never
 * brought back), and only when photo storage works. Costumes already in the catalog and ones that look like
 * a costume the owner made by hand are left out; those stay in the panel card to add by choice.
 * Batch 2 also adds the new photos of batch-1 costumes that are already there, and the starter collections.
 */
export async function autoImportStarterCatalog(opts: { storage?: ObjectStorage | null; now?: Date } = {}) {
  const storage = opts.storage === undefined ? getStorage() : opts.storage;
  if (!storage) return { ran: false as const, reason: "no_storage" as const };
  const result = { created: [] as Array<{ sku: string; productId: string }>, skipped: [] as string[], leftForOwner: [] as string[], photosAdded: 0, collections: [] as string[] };
  let ran = false;
  for (const batch of [1, 2, 3] as const) {
    if (!(await claimOnce(MARKERS[batch], { costumes: STARTER_COSTUMES.filter((c) => c.batch === batch).length }))) continue;
    ran = true;
    const status = (await starterStatus()).filter((s) => s.costume.batch === batch);
    result.leftForOwner.push(...status.filter((s) => !s.exists && s.similar).map((s) => s.costume.sku));
    const skus = status.filter((s) => !s.exists && !s.similar).map((s) => s.costume.sku);
    if (skus.length) {
      const res = await importStarterCatalog(SYSTEM_ACTOR, { skus }, { storage, now: opts.now });
      result.created.push(...res.created);
      result.skipped.push(...res.skipped);
    }
    if (batch === 2) {
      result.photosAdded += await addMissingPhotos(storage, STARTER_COSTUMES.filter((c) => c.batch === 1 && c.files.length > 1), opts.now);
    }
    if (batch !== 1) result.collections.push(...(await createStarterCollections(batch)));
    if (batch === 3) await renameStarterCollections();
  }
  return ran ? { ran: true as const, ...result } : { ran: false as const, reason: "done_before" as const };
}

export const importStarterInput = z.object({ skus: z.array(z.string()).min(1).max(STARTER_COSTUMES.length) });

type StoredPhoto = { key: string; mimeType: "image/jpeg" | "image/png"; size: number; checksum: string; file: string };

/** Puts a photo into storage first, so a costume never appears without it. */
async function storePhoto(storage: ObjectStorage, productId: string, file: string): Promise<StoredPhoto> {
  const bytes = new Uint8Array(await readFile(path.join(ASSETS, file)));
  const ext = file.split(".").pop()!;
  const key = `products/${productId}/${randomUUID()}.${ext}`;
  await storage.put(key, bytes, MIME[ext]!);
  return { key, mimeType: MIME[ext]!, size: bytes.byteLength, checksum: createHash("sha256").update(bytes).digest("hex"), file };
}

async function attach(tx: Tx, actor: Actor, productId: string, p: StoredPhoto, now?: Date) {
  await registerPhotoInTx(tx, actor, { productId, asset: { storageKey: p.key, mimeType: p.mimeType, sizeBytes: p.size, checksum: p.checksum } }, { now });
}

/**
 * Adds the chosen costumes as drafts, each with all its photos, in one transaction per costume. Costumes
 * already in the catalog are skipped, so pressing the button twice adds nothing twice.
 */
export async function importStarterCatalog(actor: Actor, raw: z.input<typeof importStarterInput>, opts: { storage?: ObjectStorage | null; now?: Date } = {}) {
  const { skus } = parseInput(importStarterInput, raw);
  await authorize(actor, Permission.CATALOG_MANAGE, "catalog.starter_import");
  const chosen = STARTER_COSTUMES.filter((c) => skus.includes(c.sku));
  if (chosen.length !== new Set(skus).size) throw new DomainError("VALIDATION", "Unknown costume in the list");
  const storage = opts.storage === undefined ? getStorage() : opts.storage;
  if (!storage) throw new DomainError("NOT_CONFIGURED", "Photo storage is not configured yet");
  const db = getPrisma();
  const created: Array<{ sku: string; productId: string }> = [];
  const skipped: string[] = [];
  for (const c of chosen) {
    if (await db.product.findUnique({ where: { sku: c.sku }, select: { id: true } })) {
      skipped.push(c.sku);
      continue;
    }
    const productId = randomUUID();
    const photos: StoredPhoto[] = [];
    for (const file of c.files) photos.push(await storePhoto(storage, productId, file));
    try {
      await withTransaction(async (tx) => {
        await tx.product.create({
          data: {
            id: productId, sku: c.sku, slug: c.sku.toLowerCase(), name: { uk: c.name }, color: c.color,
            kind: "COSTUME", isInflatable: c.inflatable, status: "DRAFT", dayPrice: null, deposit: null,
            variants: { create: [{ sizeLabel: "Один розмір", sortOrder: 0 }] },
          },
        });
        for (const p of photos) await attach(tx, actor, productId, p, opts.now);
        await audit(tx, actor, "catalog.starter_import", { type: "Product", id: productId }, { sku: c.sku, photos: c.files });
      });
      created.push({ sku: c.sku, productId });
    } catch (e) {
      // Someone added it at the same moment (double tap): already there, nothing to do.
      if (isUniqueViolation(e)) skipped.push(c.sku);
      else throw e;
    }
  }
  return { created, skipped };
}

/**
 * New photos of costumes already in the catalog (batch 2: the Grinch and the sheikh): added after the
 * existing ones, never as the cover, and never twice (same file = same checksum).
 */
async function addMissingPhotos(storage: ObjectStorage, costumes: StarterCostume[], now?: Date): Promise<number> {
  const db = getPrisma();
  let added = 0;
  for (const c of costumes) {
    const product = await db.product.findUnique({ where: { sku: c.sku }, select: { id: true, photos: { select: { originalAsset: { select: { checksum: true } } } } } });
    if (!product) continue;
    const have = new Set(product.photos.map((p) => p.originalAsset.checksum).filter(Boolean));
    for (const file of c.files.slice(1)) {
      const bytes = await readFile(path.join(ASSETS, file));
      if (have.has(createHash("sha256").update(bytes).digest("hex"))) continue;
      const stored = await storePhoto(storage, product.id, file);
      await withTransaction(async (tx) => {
        await attach(tx, SYSTEM_ACTOR, product.id, stored, now);
        await audit(tx, SYSTEM_ACTOR, "catalog.starter_photo", { type: "Product", id: product.id }, { sku: c.sku, photo: file });
      });
      have.add(stored.checksum);
      added++;
    }
  }
  return added;
}

/** The starter collections of a batch, filled with the starter costumes that are in the catalog (D-073). */
async function createStarterCollections(batch: 2 | 3): Promise<string[]> {
  const db = getPrisma();
  const made: string[] = [];
  for (const s of STARTER_COLLECTIONS.filter((c) => c.batch === batch)) {
    if (await db.collection.findUnique({ where: { slug: s.slug }, select: { id: true } })) continue;
    const products = await db.product.findMany({ where: { sku: { in: s.skus } }, select: { id: true, sku: true } });
    const ordered = s.skus.map((sku) => products.find((p) => p.sku === sku)).filter((p): p is { id: string; sku: string } => Boolean(p));
    await withTransaction(async (tx) => {
      const last = await tx.collection.findFirst({ orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
      const collection = await tx.collection.create({
        data: {
          slug: s.slug, name: { uk: s.name }, emoji: s.emoji, sortOrder: (last?.sortOrder ?? -1) + 1,
          products: { create: ordered.map((p, i) => ({ productId: p.id, sortOrder: i })) },
        },
      });
      await audit(tx, SYSTEM_ACTOR, "collection.create", { type: "Collection", id: collection.id }, { name: s.name, starter: true, costumes: ordered.length });
    });
    made.push(s.slug);
  }
  return made;
}

async function renameStarterCollections() {
  const db = getPrisma();
  for (const r of STARTER_RENAMES) {
    const c = await db.collection.findUnique({ where: { slug: r.slug } });
    // Renamed by the owner already (or never made): leave it as it is.
    if (!c || (c.name as { uk?: string } | null)?.uk !== r.from) continue;
    await withTransaction(async (tx) => {
      await tx.collection.update({ where: { id: c.id }, data: { name: { ...(c.name as object), uk: r.to } } });
      await audit(tx, SYSTEM_ACTOR, "collection.update", { type: "Collection", id: c.id }, { name: r.to, starter: true });
    });
  }
}

/**
 * Prices the owner gave in the chat (D-074; the owner chose «пришлю цены — заполни сам»). Each sheet is filled
 * into the drafts once, only into what is still empty — whatever the owner typed in the panel always wins.
 * A sheet waits (is not marked done) until all its costumes are in the catalog. Nothing is published here:
 * a costume still needs a deposit and units, and the owner publishes it.
 */
type PriceEntry = {
  sku: string; dayPrice?: number; deposit?: number; salePrice?: number;
  /** «Чим більше — тим вигідніше» (D-060): total price per day for N of this costume. */
  quantityPrices?: Array<{ quantity: number; dayPrice: number }>;
};
export const OWNER_PRICE_SHEETS: ReadonlyArray<{ id: string; source: string; entries: PriceEntry[] }> = [
  {
    id: "2026-12-01-mouse",
    source: "пост @orenda_kostumiv (фото 15 з 35) — власник 01.12.2026: «Да»",
    entries: [{
      sku: "INF-MOUSE-01", dayPrice: 50_000,
      quantityPrices: [{ quantity: 2, dayPrice: 90_000 }, { quantity: 3, dayPrice: 120_000 }, { quantity: 4, dayPrice: 140_000 }],
    }],
  },
];

export async function applyOwnerPriceSheets() {
  const db = getPrisma();
  const filled: string[] = [];
  for (const sheet of OWNER_PRICE_SHEETS) {
    const skus = sheet.entries.map((e) => e.sku);
    if ((await db.product.count({ where: { sku: { in: skus } } })) !== skus.length) continue; // not all there yet
    if (!(await claimOnce(`catalog.owner_prices:${sheet.id}`, { entries: sheet.entries.length }))) continue;
    for (const e of sheet.entries) {
      const p = await db.product.findUniqueOrThrow({ where: { sku: e.sku } });
      const data: { dayPrice?: number; deposit?: number; salePrice?: number; quantityPrices?: Array<{ quantity: number; dayPrice: number }> } = {};
      if (e.dayPrice !== undefined && p.dayPrice === null) data.dayPrice = e.dayPrice;
      if (e.deposit !== undefined && p.deposit === null) data.deposit = e.deposit;
      if (e.salePrice !== undefined && p.salePrice === null) data.salePrice = e.salePrice;
      if (e.quantityPrices && Array.isArray(p.quantityPrices) && p.quantityPrices.length === 0) {
        data.quantityPrices = parseInput(quantityPricesInput, e.quantityPrices);
      }
      if (Object.keys(data).length === 0) continue;
      await withTransaction(async (tx) => {
        await tx.product.update({ where: { id: p.id }, data });
        await audit(tx, SYSTEM_ACTOR, "catalog.owner_prices", { type: "Product", id: p.id }, { sheet: sheet.id, source: sheet.source, ...data });
      });
      filled.push(e.sku);
    }
  }
  return { filled };
}

/**
 * Owner 01.12.2026: «Показать с ценой 0 грн» — the owner's costumes go into the client catalog right away, at
 * 0 UAH a day and 0 UAH deposit; the owner then sets the real prices in the panel. Runs once per database,
 * after the costumes are in; touches only drafts (archived or already published costumes stay as they are)
 * and only empty money fields (the mouse keeps the owner's 500 UAH). Booking still needs units, which the
 * owner adds, so nothing can be booked before the owner has seen the costume.
 */
export async function publishStarterAtZero(now = new Date()) {
  const db = getPrisma();
  const skus = [...STARTER_SKUS];
  // Wait until the costumes are there (the first start after a deploy adds them just before this).
  if ((await db.product.count({ where: { sku: { in: skus } } })) === 0) return { published: [] as string[] };
  if (!(await claimOnce("catalog.starter_publish_zero", { costumes: skus.length }))) return { published: [] as string[] };
  const drafts = await db.product.findMany({ where: { sku: { in: skus }, status: "DRAFT" }, select: { id: true, sku: true, dayPrice: true, deposit: true, publishedAt: true } });
  const published: string[] = [];
  for (const p of drafts) {
    await withTransaction(async (tx) => {
      await tx.product.update({
        where: { id: p.id },
        data: { dayPrice: p.dayPrice ?? 0, deposit: p.deposit ?? 0, status: "PUBLISHED", publishedAt: p.publishedAt ?? now },
      });
      await audit(tx, SYSTEM_ACTOR, "catalog.starter_publish", { type: "Product", id: p.id }, {
        sku: p.sku, dayPrice: p.dayPrice ?? 0, deposit: p.deposit ?? 0, reason: "owner 01.12.2026: показать с ценой 0 грн",
      });
    });
    published.push(p.sku);
  }
  return { published };
}

/**
 * Starter photos whose processed version is NOT approved by itself (D-077): looked at one by one (the same
 * model and settings run on the same files) — here the background removal took away part of the costume,
 * kept a piece of furniture or half-erased a label. The original stays in the catalog and the panel still
 * offers «Схвалити»/«Відхилити» for them.
 */
export const STARTER_PHOTOS_KEEP_ORIGINAL: ReadonlySet<string> = new Set([
  "adl-sheikh-01-2.jpg", // the gold chain and the moustache of the set disappear
  "adl-grinch-01-2.jpg", // the sofa stays as if it were part of the costume
  "adl-grinch-01-3.jpg", // «7 PCS» half-erased
  "adl-aerobics80-01-1.jpg", // the colour/size label half-erased
]);

const STARTER_PHOTO_APPROVE = "catalog.starter_photo_approve";
type StarterFile = { sku: string; file: string };
let starterPhotoIndex: Promise<{ byChecksum: Map<string, StarterFile>; bySize: Map<string, StarterFile> }> | null = null;

/**
 * The starter files to approve, by sha256 and by «costume + size in bytes»: the first batch went into the
 * catalog before checksums were stored (5814939), so its originals are found by the costume and the exact
 * file size instead (only photos the server added itself, never the owner's uploads). The files never
 * change, so this is read once per process.
 */
function approvableStarterPhotos() {
  starterPhotoIndex ??= (async () => {
    const byChecksum = new Map<string, StarterFile>();
    const bySize = new Map<string, StarterFile>();
    for (const c of STARTER_COSTUMES) {
      for (const file of c.files) {
        if (STARTER_PHOTOS_KEEP_ORIGINAL.has(file)) continue;
        const bytes = await readFile(path.join(ASSETS, file));
        byChecksum.set(createHash("sha256").update(bytes).digest("hex"), { sku: c.sku, file });
        bySize.set(`${c.sku}:${bytes.byteLength}`, { sku: c.sku, file });
      }
    }
    return { byChecksum, bySize };
  })().catch((error: unknown) => {
    starterPhotoIndex = null;
    throw error;
  });
  return starterPhotoIndex;
}

/**
 * Owner 01.12.2026: «Я одобряю фотографии» — the processed versions of the starter photos go to the client
 * catalog without pressing «Схвалити» on each (D-077), except STARTER_PHOTOS_KEEP_ORIGINAL. Each photo is
 * approved once: the audit record is the marker, so a later «Відхилити» or a new processing by the owner is
 * never undone. Photos still in processing are counted in `waiting` and approved when they are done; the
 * worker asks again until nothing is waiting. `matched` = starter photos found (0 before the import).
 */
export async function approveStarterPhotos(now = new Date()) {
  const { byChecksum, bySize } = await approvableStarterPhotos();
  const rows = await getPrisma().productPhoto.findMany({
    where: {
      product: { sku: { in: [...STARTER_SKUS] } },
      OR: [
        { originalAsset: { checksum: { in: [...byChecksum.keys()] } } },
        { createdById: null, originalAsset: { checksum: null, createdById: null } },
      ],
    },
    select: {
      id: true, processingStatus: true, approvalStatus: true, processedAssetId: true,
      product: { select: { sku: true } }, originalAsset: { select: { checksum: true, sizeBytes: true } },
    },
  });
  const photos = rows.flatMap((p) => {
    const a = p.originalAsset;
    const starter = a.checksum ? byChecksum.get(a.checksum) : bySize.get(`${p.product.sku}:${a.sizeBytes}`);
    return starter ? [{ ...p, starter }] : [];
  });
  const approved: string[] = [];
  let waiting = 0;
  for (const p of photos) {
    if (p.processingStatus === "PENDING" || p.processingStatus === "PROCESSING") {
      waiting++;
      continue;
    }
    if (p.processingStatus !== "DONE" || p.approvalStatus !== "PENDING" || !p.processedAssetId) continue;
    const { starter } = p;
    const done = await withTransaction(async (tx) => {
      // Row lock: the owner may press «Схвалити»/«Відхилити» or ask for a new processing at the same moment.
      await tx.$queryRaw`SELECT id FROM "ProductPhoto" WHERE id = ${p.id}::uuid FOR UPDATE`;
      const row = await tx.productPhoto.findUnique({ where: { id: p.id }, select: { processingStatus: true, approvalStatus: true, processedAssetId: true } });
      if (row?.processingStatus !== "DONE" || row.approvalStatus !== "PENDING" || !row.processedAssetId) return false;
      if (await tx.auditLog.findFirst({ where: { action: STARTER_PHOTO_APPROVE, entityType: "ProductPhoto", entityId: p.id }, select: { id: true } })) return false;
      await tx.productPhoto.update({ where: { id: p.id }, data: { approvalStatus: "APPROVED", approvedAt: now, approvedById: null } });
      await audit(tx, SYSTEM_ACTOR, STARTER_PHOTO_APPROVE, { type: "ProductPhoto", id: p.id }, {
        sku: starter.sku, photo: starter.file, reason: "owner 01.12.2026: «Я одобряю фотографии»",
      });
      return true;
    });
    if (done) approved.push(starter.file);
  }
  return { approved, waiting, matched: photos.length };
}

/**
 * Owner 01.12.2026: «людям не нужно листать… фото дополнительные мы потом будем добавлять» (D-080) — every
 * starter costume shows its one cover photo; the other photos the server added are hidden from customers
 * once (they stay in the panel, «показати» brings one back). Photos the owner adds later are not touched.
 */
export async function hideStarterExtraPhotos() {
  const db = getPrisma();
  const skus = [...STARTER_SKUS];
  if ((await db.product.count({ where: { sku: { in: skus } } })) === 0) return { hidden: 0 };
  if (!(await claimOnce("catalog.starter_extra_hidden", { costumes: skus.length }))) return { hidden: 0 };
  const extra = await db.productPhoto.findMany({
    where: { product: { sku: { in: skus } }, isCover: false, isVisible: true, createdById: null },
    select: { id: true, productId: true },
  });
  for (const photo of extra) {
    await withTransaction(async (tx) => {
      await tx.productPhoto.update({ where: { id: photo.id }, data: { isVisible: false } });
      await audit(tx, SYSTEM_ACTOR, "photo.visibility", { type: "Product", id: photo.productId }, {
        photoId: photo.id, visible: false, reason: "owner 01.12.2026: одно фото, дополнительные — потом",
      });
    });
  }
  return { hidden: extra.length };
}

/**
 * Owner 01.12.2026 (D-084), applied once: «добавь 1 экземпляр любому костюму» — one unit for «Дід Мороз
 * (червоний)», the costume the owner tried in the cart (not inflatable, so no blower check is needed to book
 * it); pickup Mon–Sat as before, «10:00–19:00», «шаг 1 час»; «12 часов» after a return; Nova Poshta «1 и 1».
 * The pickup address stays empty: staff send it to each customer from the order (D-084).
 */
export async function applyOwnerSetup20261201() {
  const db = getPrisma();
  const costume = await db.product.findUnique({
    where: { sku: "ADL-DIDMOROZ-01" },
    select: { id: true, variants: { where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true }, take: 1 }, _count: { select: { units: true } } },
  });
  if (!costume) return { ran: false as const }; // the owner's costumes are not there yet: next start
  if (!(await claimOnce("setup.owner:2026-12-01", { costumes: 1 }))) return { ran: false as const };
  const current = await getSettings();
  await updateSettings(SYSTEM_ACTOR, {
    pickup: { enabled: true, openTime: "10:00", closeTime: "19:00", slotMinutes: 60, weekdays: current.pickup.weekdays.length ? current.pickup.weekdays : [1, 2, 3, 4, 5, 6] },
    buffers: { afterHours: 12 },
    novaPoshta: { enabled: true, outboundTransitDays: 1, returnTransitDays: 1 },
  });
  let unit: string | null = null;
  const variant = costume.variants[0];
  if (costume._count.units === 0 && variant) {
    unit = (await createUnit(SYSTEM_ACTOR, { productId: costume.id, variantId: variant.id, inventoryPrefix: "DIDMOROZ" })).inventoryNumber;
  }
  return { ran: true as const, unit };
}

/** The model part of an SKU («ADL-SANTA-01» → «SANTA-01»): the inventory number of its first unit is «SANTA-01-001». */
const modelOf = (sku: string) => sku.replace(/^[A-Z]{2,4}-/, "");

/**
 * Owner 01.12.2026, applied once (D-085, D-086): «поставим пока все минимальную цену 1, чтобы протестировать покупку
 * и заполнение данных», then «Сделай всем как мышке» and «я и в мышке не могу на дату нажать… дорабатывай все»:
 * - every costume still at 0 ₴ a day gets the mouse's rental prices (the owner's sheet: 500 ₴; 2–4 for 900/1200/1400);
 * - every costume without a sale price gets 1 ₴, to try buying;
 * - every costume without a unit gets one (MODEL-001); an inflatable one is marked «вентилятор перевірено» on the
 *   owner's word for this test (without it an inflatable cannot be booked) — the owner checks the blower before
 *   handing it out and changes the status in the panel.
 * Prices the owner set and deposits stay; everything is changed in the panel as usual afterwards.
 */
export async function prepareCatalogForTesting20261201(now = new Date()) {
  const db = getPrisma();
  const mouse = await db.product.findUnique({ where: { sku: "INF-MOUSE-01" }, select: { dayPrice: true, quantityPrices: true } });
  if (!mouse?.dayPrice) return { ran: false as const }; // the mouse and its price are not there yet: next start
  const costumes = await db.product.findMany({
    where: { kind: "COSTUME", status: { not: "ARCHIVED" } },
    orderBy: { sku: "asc" },
    select: {
      id: true, sku: true, isInflatable: true, dayPrice: true, salePrice: true, quantityPrices: true,
      variants: { where: { isActive: true }, orderBy: { sortOrder: "asc" }, take: 1, select: { id: true } },
      _count: { select: { units: true } },
    },
  });
  if (!(await claimOnce("catalog.ready_for_testing:2026-12-01", { costumes: costumes.length }))) return { ran: false as const };
  const tiers = Array.isArray(mouse.quantityPrices) ? (mouse.quantityPrices as Array<{ quantity: number; dayPrice: number }>) : [];
  const result = { rent: 0, sale: 0, units: [] as string[] };
  for (const c of costumes) {
    const unpriced = c.dayPrice === 0 || c.dayPrice === null;
    const noTiers = !Array.isArray(c.quantityPrices) || c.quantityPrices.length === 0;
    const patch = {
      ...(unpriced ? { dayPrice: mouse.dayPrice, ...(noTiers && tiers.length ? { quantityPrices: tiers } : {}) } : {}),
      ...(c.salePrice === null ? { salePrice: 100 } : {}),
    };
    if (Object.keys(patch).length) await updateProduct(SYSTEM_ACTOR, { productId: c.id, patch });
    if (unpriced) result.rent++;
    if ("salePrice" in patch) result.sale++;
    const variant = c.variants[0];
    if (c._count.units === 0 && variant) {
      const unit = await createUnit(SYSTEM_ACTOR, {
        productId: c.id, variantId: variant.id, inventoryNumber: `${modelOf(c.sku)}-001`, acquiredAt: now,
        ...(c.isInflatable
          ? { techStatus: "OK" as const, notes: "Вентилятор відмічено «перевірено» для тесту за вказівкою власника 01.12.2026 — перевірте перед видачею." }
          : {}),
      });
      result.units.push(unit.inventoryNumber);
    }
  }
  return { ran: true as const, ...result };
}
