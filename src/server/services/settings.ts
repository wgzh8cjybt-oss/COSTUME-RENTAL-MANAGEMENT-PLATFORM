import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { DeliveryMethod } from "@/generated/prisma/enums";
import { getPrisma } from "@/server/db/client";
import type { Db } from "@/server/db/tx";
import { SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";

/**
 * Business settings edited by the owner. Every financial / time rule starts EMPTY (null):
 * the system never invents values (SPEC §10, D-008). Booking is refused with
 * SETTINGS_INCOMPLETE until the required rules are set.
 */
const localizedText = z.object({ uk: z.string().min(1), ru: z.string().min(1).optional() });
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:mm");

/**
 * How billable rental days are counted (SPEC §10):
 * - HOURS_24: each started 24 h period on the Kyiv wall clock (owner's choice, D-024);
 * - NIGHTS: end date − start date;
 * - CALENDAR_DAYS: end date − start date + 1 (both days included).
 */
export const RentalDayMode = z.enum(["HOURS_24", "NIGHTS", "CALENDAR_DAYS"]);
export type RentalDayMode = z.infer<typeof RentalDayMode>;

const overduePenalty = z.discriminatedUnion("mode", [
  /** Fixed amount (kopecks) per overdue day per unit. */
  z.object({ mode: z.literal("FIXED_PER_DAY"), amountPerDay: z.int().positive() }),
  /** Percent of the unit's day price per overdue day. */
  z.object({ mode: z.literal("DAY_PRICE_PERCENT"), percent: z.number().positive().max(1000) }),
]);

export const settingsSchema = z.object({
  rental: z
    .object({
      /** Owner: 24-hour days (D-024). */
      dayMode: RentalDayMode.nullable().default("HOURS_24"),
      /** Owner: minimum rental 24 hours (stage 5, D-049). Null = no minimum beyond products' own. */
      minRentalHours: z.int().min(1).max(24 * 60).nullable().default(24),
      durationDiscounts: z
        .array(z.object({ minDays: z.int().min(2), percent: z.number().gt(0).max(100) }))
        .default([]),
      fees: z
        .array(z.object({ code: z.string().min(1).max(40), name: localizedText, amount: z.int().positive() }))
        .default([]),
      overduePenalty: overduePenalty.nullable().default(null),
    })
    .prefault({}),
  /** Preparation (before) and return/inspection/cleaning (after) buffers in hours. */
  buffers: z
    .object({
      beforeHours: z.int().min(0).max(24 * 60).nullable().default(null),
      afterHours: z.int().min(0).max(24 * 60).nullable().default(null),
    })
    .prefault({}),
  novaPoshta: z
    .object({
      enabled: z.boolean().default(false),
      /** Days in transit to the customer, added before the rental start (answer 2, stage 2). */
      outboundTransitDays: z.int().min(0).max(30).nullable().default(null),
      /** Days in transit back, added after the rental end. */
      returnTransitDays: z.int().min(0).max(30).nullable().default(null),
      /**
       * Waybill data (D-069), filled by the owner: who sends, the contact phone, and the city and
       * branch parcels leave from (rentals also come back there). Null = not filled yet: the TTN
       * preview says so instead of guessing.
       */
      senderName: z.string().trim().min(2).max(120).nullable().default(null),
      senderPhone: z.string().regex(/^\+380\d{9}$/).nullable().default(null),
      senderCity: z.string().trim().min(2).max(80).nullable().default(null),
      senderWarehouse: z.string().trim().min(1).max(160).nullable().default(null),
      /** Who pays Nova Poshta for delivery: the recipient at the branch, or the sender. */
      payer: z.enum(["RECIPIENT", "SENDER"]).nullable().default(null),
      /**
       * Cash on delivery (D-078): «Грошовий переказ» (the money comes back to the sender) or «Контроль
       * оплати» (needs a contract with Nova Poshta). Null = not chosen: no cash on delivery in waybills.
       */
      codMethod: z.enum(["MONEY_TRANSFER", "PAYMENT_CONTROL"]).nullable().default(null),
      /**
       * The sender in Nova Poshta (D-078): found by «Перевірити ключ» (counterparty and contact person of
       * the account) and chosen from the Nova Poshta directory (city, branch). Null until then.
       */
      senderCounterpartyRef: z.string().trim().min(1).max(64).nullable().default(null),
      senderContactRef: z.string().trim().min(1).max(64).nullable().default(null),
      senderCityRef: z.string().trim().min(1).max(64).nullable().default(null),
      senderWarehouseRef: z.string().trim().min(1).max(64).nullable().default(null),
      /** The owner as the recipient of return waybills (D-078): made through the API at the first return. */
      returnRecipientCounterpartyRef: z.string().trim().min(1).max(64).nullable().default(null),
      returnRecipientContactRef: z.string().trim().min(1).max(64).nullable().default(null),
      /** The last «Перевірити ключ»: when it passed, or what Nova Poshta answered. */
      apiCheckedAt: z.string().max(40).nullable().default(null),
      apiCheckError: z.string().max(500).nullable().default(null),
    })
    .prefault({}),
  /**
   * Pickup point. The address changes from time to time (owner, stage 3): it is edited here and
   * copied into each booking; staff can change it in a specific booking (D-038).
   */
  pickup: z
    .object({
      enabled: z.boolean().default(false),
      address: z.string().min(1).nullable().default(null),
      instructions: z.string().min(1).nullable().default(null),
      /** ISO weekdays when handover/return is possible: 1 = Mon … 7 = Sun (owner: Mon–Sat, D-038). */
      weekdays: z.array(z.int().min(1).max(7)).default([1, 2, 3, 4, 5, 6]),
      openTime: hhmm.nullable().default(null),
      closeTime: hhmm.nullable().default(null),
      slotMinutes: z.int().min(5).max(24 * 60).nullable().default(null),
    })
    .prefault({})
    .refine((p) => !p.openTime || !p.closeTime || p.openTime < p.closeTime, {
      message: "openTime must be before closeTime",
      path: ["closeTime"],
    }),
  /** Brand shown in the bots and the Mini App — chosen by the owner (D-043), editable here. */
  brand: z.object({ name: z.string().trim().min(1).max(60).default("Агентство «Святкове сяйво»") }).prefault({}),
  /**
   * Customer notifications. Return reminders: any of 24 / 12 / 8 / 4 / 2 hours before the deadline; owner's
   * choice 24 + 4 + 2 (stages 6A/5, D-044); an empty list = no reminders.
   */
  notifications: z
    .object({
      returnReminderHours: z
        .array(z.union([z.literal(24), z.literal(12), z.literal(8), z.literal(4), z.literal(2)]))
        .default([24, 4, 2])
        .transform((hours) => [...new Set(hours)].sort((a, b) => b - a)),
    })
    .prefault({}),
  /**
   * Telegram group (stage 6C, D-058): greet new members with a button into the bot; the greeting is
   * deleted after N minutes to keep the group clean (0 = keep). Defaults chosen by Claude, owner can change.
   */
  community: z
    .object({
      welcomeEnabled: z.boolean().default(true),
      welcomeDeleteMinutes: z.int().min(0).max(1440).default(10),
    })
    .prefault({}),
  /** Unpaid hold policy (SPEC §7). Off by default; the term is never invented (D-007). */
  prepayment: z
    .object({
      enabled: z.boolean().default(false),
      holdMinutes: z.int().positive().nullable().default(null),
    })
    .prefault({})
    .refine((p) => !p.enabled || p.holdMinutes !== null, {
      message: "holdMinutes is required when the prepayment policy is enabled",
      path: ["holdMinutes"],
    }),
});

export type BusinessSettings = z.infer<typeof settingsSchema>;
export type SettingsPatch = { [K in keyof BusinessSettings]?: Partial<BusinessSettings[K]> };

export async function getSettings(db: Db = getPrisma()): Promise<BusinessSettings> {
  const row = await db.businessSettings.findUnique({ where: { id: 1 } });
  return settingsSchema.parse(row?.data ?? {});
}

/** Shallow-merges each section of the patch and validates the result. */
export async function updateSettings(actor: Actor, patch: SettingsPatch): Promise<BusinessSettings> {
  await authorize(actor, Permission.SETTINGS_MANAGE, "settings.update");
  const db = getPrisma();
  const current = await getSettings(db);
  const merged: Record<string, unknown> = { ...current };
  for (const [section, value] of Object.entries(patch)) {
    merged[section] = { ...(current as Record<string, object>)[section], ...value };
  }
  // A sender city or branch typed by hand no longer matches the one chosen from the Nova Poshta directory.
  const np = patch.novaPoshta as Partial<BusinessSettings["novaPoshta"]> | undefined;
  if (np) {
    const next = merged.novaPoshta as BusinessSettings["novaPoshta"];
    if ("senderCity" in np && np.senderCity !== current.novaPoshta.senderCity && !("senderCityRef" in np)) {
      next.senderCityRef = null;
      next.senderWarehouseRef = null;
    }
    if ("senderWarehouse" in np && np.senderWarehouse !== current.novaPoshta.senderWarehouse && !("senderWarehouseRef" in np)) {
      next.senderWarehouseRef = null;
    }
    // The owner as a return recipient in Nova Poshta was made from the old name or phone.
    if (("senderName" in np && np.senderName !== current.novaPoshta.senderName) || ("senderPhone" in np && np.senderPhone !== current.novaPoshta.senderPhone)) {
      next.returnRecipientCounterpartyRef = null;
      next.returnRecipientContactRef = null;
    }
  }
  const parsed = settingsSchema.safeParse(merged);
  if (!parsed.success) {
    throw new DomainError("VALIDATION", "Invalid settings", z.treeifyError(parsed.error));
  }
  const data = parsed.data as unknown as Prisma.InputJsonValue;
  await db.$transaction(async (tx) => {
    await tx.businessSettings.upsert({
      where: { id: 1 },
      create: { id: 1, data, updatedById: actor.type === "STAFF" ? actor.staffId : null },
      update: { data, updatedById: actor.type === "STAFF" ? actor.staffId : null },
    });
    await audit(tx, actor, "settings.update", { type: "BusinessSettings", id: "1" }, { patch } as Prisma.InputJsonValue);
  });
  return parsed.data;
}

/**
 * Server-side only (D-078): Nova Poshta references the server found through the API (the owner as a return
 * recipient). Not reachable from any request; recorded in the audit log as the system.
 */
export async function saveNovaPoshtaRefs(
  refs: Partial<Pick<BusinessSettings["novaPoshta"], "returnRecipientCounterpartyRef" | "returnRecipientContactRef">>,
): Promise<void> {
  const db = getPrisma();
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('business-settings'))`;
    const current = await getSettings(tx as unknown as Db);
    const parsed = settingsSchema.parse({ ...current, novaPoshta: { ...current.novaPoshta, ...refs } });
    const data = parsed as unknown as Prisma.InputJsonValue;
    await tx.businessSettings.upsert({ where: { id: 1 }, create: { id: 1, data }, update: { data } });
    await audit(tx, SYSTEM_ACTOR, "settings.np_refs", { type: "BusinessSettings", id: "1" }, { fields: Object.keys(refs) });
  });
}

export type BookingRules = {
  dayMode: RentalDayMode;
  bufferBeforeHours: number;
  bufferAfterHours: number;
  outboundTransitDays: number;
  returnTransitDays: number;
};

/** Returns the rules needed to book with `method`, or throws SETTINGS_INCOMPLETE listing what is missing. */
export function requireBookingRules(settings: BusinessSettings, method: DeliveryMethod): BookingRules {
  const missing: string[] = [];
  if (settings.rental.dayMode === null) missing.push("rental.dayMode");
  if (settings.buffers.afterHours === null) missing.push("buffers.afterHours");
  if (method === "PICKUP") {
    if (!settings.pickup.enabled) missing.push("pickup.enabled");
    // The address may be sent to each customer by staff after the order (owner 01.12.2026, D-084).
    if (settings.pickup.weekdays.length === 0) missing.push("pickup.weekdays");
    if (settings.pickup.openTime === null) missing.push("pickup.openTime");
    if (settings.pickup.closeTime === null) missing.push("pickup.closeTime");
    if (settings.pickup.slotMinutes === null) missing.push("pickup.slotMinutes");
  } else {
    if (!settings.novaPoshta.enabled) missing.push("novaPoshta.enabled");
    if (settings.novaPoshta.outboundTransitDays === null) missing.push("novaPoshta.outboundTransitDays");
    if (settings.novaPoshta.returnTransitDays === null) missing.push("novaPoshta.returnTransitDays");
  }
  if (missing.length > 0) {
    throw new DomainError("SETTINGS_INCOMPLETE", "Business settings are not complete", { missing });
  }
  return {
    dayMode: settings.rental.dayMode!,
    // Owner 30.11 (D-062): no separate preparation before hand-over — the cleaning time after return covers it.
    bufferBeforeHours: settings.buffers.beforeHours ?? 0,
    bufferAfterHours: settings.buffers.afterHours!,
    outboundTransitDays: method === "NOVA_POSHTA" ? settings.novaPoshta.outboundTransitDays! : 0,
    returnTransitDays: method === "NOVA_POSHTA" ? settings.novaPoshta.returnTransitDays! : 0,
  };
}
