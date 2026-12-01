import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getPrisma } from "@/server/db/client";
import { isUniqueViolation, withTransaction } from "@/server/db/tx";
import { SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { getStorage, type ObjectStorage } from "@/server/integrations/storage";
import { parseInput } from "@/server/validation";
import { audit } from "./audit";
import { registerPhotoInTx } from "./media";

/**
 * The owner's own costumes (D-071): the 12 photos the owner sent in the chat (30.11.2026), shipped with
 * the app in `assets/starter-catalog`. The owner picks which to add; each becomes a DRAFT with its
 * photo (queued for background removal like any upload), a name and an SKU in the format of the «i»
 * hint. Prices, deposit, units and sizes are left to the owner (owner 30.11: «цены укажем через
 * админ-панель, экземпляры выставим сами»): a draft without a price cannot be published.
 * Names and colours are read from the photos — the owner can rename anything.
 */
type StarterCostume = { n: number; sku: string; name: string; color: string | null; inflatable: boolean; file: string };

export const STARTER_COSTUMES: readonly StarterCostume[] = [
  { n: 1, sku: "ADL-SHEIKH-01", name: "Арабський шейх (біла кандура)", color: "білий", inflatable: false, file: "costume-01.jpg" },
  { n: 2, sku: "ADL-SHEIKH-02", name: "Арабський шейх (кандура із золотим кантом)", color: "білий", inflatable: false, file: "costume-02.jpg" },
  { n: 3, sku: "ADL-SNOWMAIDEN-01", name: "Снігуронька", color: "синій", inflatable: false, file: "costume-03.jpg" },
  { n: 4, sku: "INF-RACCOON-01", name: "Надувний єнот", color: "сірий", inflatable: true, file: "costume-04.jpg" },
  { n: 5, sku: "ADL-RETRO80-01", name: "Спортивний костюм 80-х (бузковий)", color: "бузковий", inflatable: false, file: "costume-05.jpg" },
  { n: 6, sku: "INF-FROG-01", name: "Надувна жаба", color: "зелений", inflatable: true, file: "costume-06.jpg" },
  { n: 7, sku: "ADL-RETRO80-02", name: "Спортивний костюм 80-х (яскравий принт)", color: "різнокольоровий", inflatable: false, file: "costume-07.jpg" },
  { n: 8, sku: "INF-POLARBEAR-01", name: "Надувний білий ведмідь", color: "білий", inflatable: true, file: "costume-08.jpg" },
  { n: 9, sku: "INF-TREX-01", name: "Надувний динозавр T-Rex", color: null, inflatable: true, file: "costume-09.jpg" },
  { n: 10, sku: "ADL-GRINCH-01", name: "Грінч", color: "зелений", inflatable: false, file: "costume-10.jpg" },
  { n: 11, sku: "ADL-SANTA-01", name: "Санта Клаус", color: "червоний", inflatable: false, file: "costume-11.jpg" },
  { n: 12, sku: "INF-CAT-01", name: "Надувний рудий кіт", color: "рудий", inflatable: true, file: "costume-12.jpg" },
];

const ASSETS = path.join(process.cwd(), "assets", "starter-catalog");
const MIME: Record<string, "image/jpeg" | "image/png"> = { jpg: "image/jpeg", png: "image/png" };

/** «Надувний динозавр T-Rex» and «надувний динозавр» are the same costume for the owner's eye. */
const normal = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function similarTo(name: string, existing: Array<{ name: string; sku: string }>) {
  const a = normal(name);
  return existing.find((e) => {
    const b = normal(e.name);
    return b.length >= 4 && (a.startsWith(b) || b.startsWith(a));
  }) ?? null;
}

/** Which costumes are already in the catalog (by SKU) and which look like one the owner made by hand. */
async function starterStatus() {
  const products = await getPrisma().product.findMany({ select: { sku: true, name: true } });
  const bySku = new Set(products.map((p) => p.sku));
  const names = products.map((p) => ({ sku: p.sku, name: (p.name as { uk?: string } | null)?.uk ?? "" }));
  return STARTER_COSTUMES.map((c) => {
    const similar = bySku.has(c.sku) ? null : similarTo(c.name, names);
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
        n: c.n, sku: c.sku, name: c.name, inflatable: c.inflatable, exists, similar,
        thumb: thumb ? `data:image/jpeg;base64,${thumb.toString("base64")}` : null,
      };
    }),
  );
  return { items, storage: getStorage() !== null };
}

/**
 * Owner 01.12.2026 («сделай мне это в бот-аппе»): the worker adds the owner's costumes by itself, so nobody
 * has to press the button. It runs once per database (a marker in the audit log, claimed under a lock, so
 * two workers cannot both run it and a costume the owner later removes or renames is never brought back),
 * and only when photo storage works. Costumes already in the catalog and ones that look like a costume the
 * owner made by hand are left out; those stay in the panel card to add by choice.
 */
export async function autoImportStarterCatalog(opts: { storage?: ObjectStorage | null; now?: Date } = {}) {
  const storage = opts.storage === undefined ? getStorage() : opts.storage;
  if (!storage) return { ran: false as const, reason: "no_storage" as const };
  const claimed = await withTransaction(async (tx) => {
    const [lock] = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('starter-catalog-auto')) AS ok`;
    if (!lock?.ok || (await tx.auditLog.findFirst({ where: { action: "catalog.starter_auto" }, select: { id: true } }))) return false;
    await tx.auditLog.create({ data: { actorType: "SYSTEM", action: "catalog.starter_auto", data: { costumes: STARTER_COSTUMES.length } } });
    return true;
  });
  if (!claimed) return { ran: false as const, reason: "done_before" as const };
  const status = await starterStatus();
  const skus = status.filter((s) => !s.exists && !s.similar).map((s) => s.costume.sku);
  const leftForOwner = status.filter((s) => !s.exists && s.similar).map((s) => s.costume.sku);
  if (skus.length === 0) return { ran: true as const, created: [], skipped: [], leftForOwner };
  const res = await importStarterCatalog(SYSTEM_ACTOR, { skus }, { storage, now: opts.now });
  return { ran: true as const, ...res, leftForOwner };
}

export const importStarterInput = z.object({ skus: z.array(z.string()).min(1).max(STARTER_COSTUMES.length) });

/**
 * Adds the chosen costumes as drafts, each with its photo, in one transaction per costume (the photo is
 * stored first, so a costume never appears without it). Costumes already in the catalog are skipped,
 * so pressing the button twice adds nothing twice.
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
    const bytes = new Uint8Array(await readFile(path.join(ASSETS, c.file)));
    const ext = c.file.split(".").pop()!;
    const productId = randomUUID();
    const key = `products/${productId}/${randomUUID()}.${ext}`;
    await storage.put(key, bytes, MIME[ext]!);
    try {
      await withTransaction(async (tx) => {
        await tx.product.create({
          data: {
            id: productId, sku: c.sku, slug: c.sku.toLowerCase(), name: { uk: c.name }, color: c.color,
            kind: "COSTUME", isInflatable: c.inflatable, status: "DRAFT", dayPrice: null, deposit: null,
            variants: { create: [{ sizeLabel: "Один розмір", sortOrder: 0 }] },
          },
        });
        await registerPhotoInTx(tx, actor, { productId, asset: { storageKey: key, mimeType: MIME[ext]!, sizeBytes: bytes.byteLength } }, { now: opts.now });
        await audit(tx, actor, "catalog.starter_import", { type: "Product", id: productId }, { sku: c.sku, photo: c.file });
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
