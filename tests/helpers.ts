import { randomUUID } from "node:crypto";
import { getPrisma } from "@/server/db/client";
import type { Actor } from "@/server/auth/actor";
import { createProduct } from "@/server/services/catalog";
import { createUnit } from "@/server/services/inventory";
import { updateSettings, type SettingsPatch } from "@/server/services/settings";
import { createBooking, type CreateBookingInput } from "@/server/services/booking";
import { isDomainError, type DomainErrorCode } from "@/server/errors";

export const db = () => getPrisma();

/** Fixed "now" for tests: 01.12.2026 10:00 Kyiv (08:00 UTC). */
export const NOW = new Date("2026-12-01T08:00:00.000Z");
export const hoursAfter = (d: Date, h: number) => new Date(d.getTime() + h * 3_600_000);

export async function resetDb() {
  const tables = await db().$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const list = tables.map((t) => `"${t.tablename}"`).join(", ");
  await db().$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

let tgSeq = 1000;

export async function makeOwner(): Promise<Actor> {
  const s = await db().staffUser.create({ data: { telegramId: BigInt(tgSeq++), name: "Owner", role: "OWNER" } });
  return { type: "STAFF", staffId: s.id, role: "OWNER", permissions: [] };
}

export async function makeStaff(permissions: string[] = []): Promise<Actor> {
  const s = await db().staffUser.create({ data: { telegramId: BigInt(tgSeq++), name: "Staff", role: "STAFF", permissions } });
  return { type: "STAFF", staffId: s.id, role: "STAFF", permissions };
}

export async function makeCustomer(): Promise<Actor & { type: "CUSTOMER" }> {
  const c = await db().customer.create({ data: { telegramId: BigInt(tgSeq++), firstName: "Test" } });
  return { type: "CUSTOMER", customerId: c.id };
}

/** Test values chosen explicitly here — production values come from the owner (D-008). */
export const TEST_SETTINGS: SettingsPatch = {
  rental: { dayMode: "HOURS_24" },
  buffers: { beforeHours: 12, afterHours: 24 },
  novaPoshta: { enabled: true, outboundTransitDays: 1, returnTransitDays: 1 },
  pickup: {
    enabled: true, address: "Kyiv, test address 1",
    weekdays: [1, 2, 3, 4, 5, 6, 7], openTime: "00:00", closeTime: "23:59", slotMinutes: 60,
  },
};

export async function configure(owner: Actor, extra: SettingsPatch = {}) {
  await updateSettings(owner, TEST_SETTINGS);
  if (Object.keys(extra).length) await updateSettings(owner, extra);
}

let skuSeq = 1;

export async function makeCostume(
  owner: Actor,
  opts: {
    units?: number;
    sizes?: string[];
    inflatable?: boolean;
    dayPrice?: number;
    deposit?: number;
    techStatus?: "UNCHECKED" | "OK" | "FAULTY";
    minDays?: number;
  } = {},
) {
  const n = skuSeq++;
  const sizes = opts.sizes ?? ["ONE"];
  const product = await createProduct(owner, {
    sku: `TST-${n}`,
    slug: `test-costume-${n}`,
    name: { uk: `Костюм ${n}` },
    isInflatable: opts.inflatable ?? false,
    dayPrice: opts.dayPrice ?? 80_000,
    deposit: opts.deposit ?? 200_000,
    minDays: opts.minDays,
    variants: sizes.map((s) => ({ sizeLabel: s })),
  });
  await db().product.update({ where: { id: product.id }, data: { status: "PUBLISHED" } });
  const units: Record<string, string[]> = {};
  for (const v of product.variants) {
    units[v.sizeLabel] = [];
    for (let i = 0; i < (opts.units ?? 1); i++) {
      const u = await createUnit(owner, {
        productId: product.id,
        variantId: v.id,
        inventoryPrefix: `T${n}${v.sizeLabel.replace(/[^A-Z]/gi, "").slice(0, 3) || "X"}`.replace(/\d/g, "N").slice(0, 10),
        techStatus: opts.techStatus ?? (opts.inflatable ? "OK" : undefined),
      });
      units[v.sizeLabel]!.push(u.id);
    }
  }
  const variant = (label = sizes[0]!) => product.variants.find((v) => v.sizeLabel === label)!.id;
  return { product, variant, units };
}

export function pickupBooking(variantId: string, overrides: Partial<CreateBookingInput> = {}): CreateBookingInput {
  return {
    idempotencyKey: randomUUID(),
    deliveryMethod: "PICKUP",
    pickupAt: "2026-12-10T10:00",
    returnAt: "2026-12-12T10:00",
    items: [{ variantId, quantity: 1 }],
    contactName: "Олена",
    contactPhone: "067 123 45 67",
    ...overrides,
  };
}

export function npBooking(variantId: string, overrides: Partial<CreateBookingInput> = {}): CreateBookingInput {
  return {
    idempotencyKey: randomUUID(),
    deliveryMethod: "NOVA_POSHTA",
    startDate: "2026-12-20",
    endDate: "2026-12-22",
    items: [{ variantId, quantity: 1 }],
    contactName: "Олена",
    contactPhone: "+380671234567",
    novaPoshta: { recipientName: "Олена Тест", recipientPhone: "0671234567", city: "Київ", warehouse: "Відділення №1" },
    ...overrides,
  };
}

export async function book(actor: Actor, input: CreateBookingInput, now = NOW) {
  return createBooking(actor, input, { now });
}

export async function expectDomainError(promise: Promise<unknown>, code: DomainErrorCode) {
  try {
    await promise;
  } catch (error) {
    if (isDomainError(error, code)) return error;
    throw error;
  }
  throw new Error(`Expected DomainError ${code}, but the call succeeded`);
}
