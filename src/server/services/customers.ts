import { z } from "zod";
import type { Customer, Prisma } from "@/generated/prisma/client";
import type { Actor } from "@/server/auth/actor";
import { authorize, hasPermission, Permission } from "@/server/auth/permissions";
import { getPrisma } from "@/server/db/client";
import type { Tx } from "@/server/db/tx";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { customerTtnCard } from "./admin-panel";

/**
 * Customer base (stage 6C, D-058): questionnaire answers, marketing consent, erasure on request,
 * and the owner's list / card in the panel. Consent changes are always written to the audit log
 * (append-only) — that is the evidence of consent required for broadcasts.
 */

type Named = Pick<Customer, "profileFirstName" | "profileLastName" | "firstName" | "lastName">;

/** What the person entered in the questionnaire, otherwise the Telegram profile name. */
export function customerName(c: Named): string {
  const profile = [c.profileFirstName, c.profileLastName].filter(Boolean).join(" ");
  return profile || [c.firstName, c.lastName].filter(Boolean).join(" ");
}

/** A person can receive broadcasts: consent given, reachable in Telegram, data not erased. */
export const subscribedWhere: Prisma.CustomerWhereInput = {
  marketingConsent: true,
  telegramId: { not: null },
  botBlockedAt: null,
  anonymizedAt: null,
};

/** Letters (any alphabet), apostrophes, hyphens and spaces; 1–60 characters. */
export function cleanName(value: string | null | undefined): string | null {
  const t = (value ?? "").trim().replace(/\s+/g, " ");
  return t.length >= 1 && t.length <= 60 && /^\p{L}[\p{L}\p{M}'’ʼ\- ]*$/u.test(t) ? t : null;
}

export type ConsentVia = "checkout" | "questionnaire" | "command" | "profile" | "broadcast_button";

export async function setMarketingConsent(
  tx: Tx,
  customerId: string,
  consent: boolean,
  via: ConsentVia,
  now = new Date(),
): Promise<void> {
  const current = await tx.customer.findUniqueOrThrow({ where: { id: customerId }, select: { marketingConsent: true } });
  if (current.marketingConsent === consent) return;
  await tx.customer.update({ where: { id: customerId }, data: { marketingConsent: consent, marketingConsentAt: now } });
  await tx.auditLog.create({
    data: {
      actorType: "CUSTOMER",
      actorId: customerId,
      action: consent ? "customer.marketing_consent" : "customer.marketing_opt_out",
      entityType: "Customer",
      entityId: customerId,
      data: { via },
    },
  });
}

export async function saveProfile(
  tx: Tx,
  customerId: string,
  input: { firstName: string; lastName: string; phone: string; phoneVerified: boolean },
  now = new Date(),
): Promise<Customer> {
  return tx.customer.update({
    where: { id: customerId },
    data: {
      profileFirstName: input.firstName,
      profileLastName: input.lastName,
      phone: input.phone,
      phoneVerified: input.phoneVerified,
      profileCompletedAt: now,
    },
  });
}

/**
 * Contacts are asked only at checkout (owner's rule): the booking's name / surname become the customer's
 * profile, and the optional «news and promotions» checkbox gives consent. An unticked box never
 * unsubscribes someone who already agreed. The phone is saved by the booking itself.
 */
export async function saveCheckoutProfile(
  tx: Tx,
  customerId: string,
  input: { firstName?: unknown; lastName?: unknown; marketingConsent?: unknown },
  now = new Date(),
): Promise<void> {
  const firstName = cleanName(typeof input.firstName === "string" ? input.firstName : null);
  const lastName = cleanName(typeof input.lastName === "string" ? input.lastName : null);
  if (firstName && lastName) {
    const c = await tx.customer.findUniqueOrThrow({ where: { id: customerId }, select: { profileCompletedAt: true } });
    await tx.customer.update({
      where: { id: customerId },
      data: { profileFirstName: firstName, profileLastName: lastName, profileCompletedAt: c.profileCompletedAt ?? now },
    });
  }
  if (input.marketingConsent === true) await setMarketingConsent(tx, customerId, true, "checkout", now);
}

const OPEN_STATUSES_EXCLUDED = ["COMPLETED", "CANCELLED"] as const;

/**
 * Erases personal data at the person's request. Refused while a booking is open (we still need to
 * reach the person). Bookings keep their own contact snapshot: accounting records are never deleted.
 */
export async function anonymizeCustomer(tx: Tx, customerId: string, now = new Date()): Promise<"done" | "open_bookings"> {
  const open = await tx.booking.count({ where: { customerId, status: { notIn: [...OPEN_STATUSES_EXCLUDED] } } });
  if (open > 0) return "open_bookings";
  const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
  await tx.groupMember.deleteMany({ where: { customerId } });
  if (customer.telegramId) await tx.botConversation.deleteMany({ where: { bot: "client", chatId: customer.telegramId } });
  await tx.customer.update({
    where: { id: customerId },
    data: {
      telegramId: null,
      firstName: null,
      lastName: null,
      username: null,
      phone: null,
      phoneVerified: false,
      profileFirstName: null,
      profileLastName: null,
      profileCompletedAt: null,
      marketingConsent: false,
      marketingConsentAt: now,
      anonymizedAt: now,
    },
  });
  await tx.auditLog.create({
    data: { actorType: "CUSTOMER", actorId: customerId, action: "customer.anonymized", entityType: "Customer", entityId: customerId },
  });
  return "done";
}

// ───────────────────────────── Panel (owner) ─────────────────────────────

const PAGE_SIZE = 50;
const listInput = z.object({
  q: z.string().trim().max(100).optional(),
  filter: z.enum(["all", "subscribed", "group", "bookings"]).default("all"),
  page: z.coerce.number().int().min(0).max(1000).default(0),
});

function searchWhere(q: string | undefined): Prisma.CustomerWhereInput {
  if (!q || q.length < 2) return {};
  const digits = q.replace(/\D/g, "");
  const text = q.replace(/^@/, "");
  const fields = ["profileFirstName", "profileLastName", "firstName", "lastName", "username"] as const;
  return {
    OR: [
      ...fields.map((f) => ({ [f]: { contains: text, mode: "insensitive" as const } })),
      ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
    ],
  };
}

export async function listCustomers(actor: Actor, raw: unknown) {
  await authorize(actor, Permission.CUSTOMERS_VIEW, "customers.list");
  const input = parseInput(listInput, raw);
  const db = getPrisma();
  const filterWhere: Record<typeof input.filter, Prisma.CustomerWhereInput> = {
    all: {},
    subscribed: subscribedWhere,
    group: { groupMemberships: { some: {} } },
    bookings: { bookings: { some: {} } },
  };
  const where: Prisma.CustomerWhereInput = { AND: [{ anonymizedAt: null }, filterWhere[input.filter], searchWhere(input.q)] };
  const [rows, total, counts] = await Promise.all([
    db.customer.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: input.page * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true, firstName: true, lastName: true, profileFirstName: true, profileLastName: true, username: true,
        phone: true, phoneVerified: true, marketingConsent: true, source: true, botBlockedAt: true,
        profileCompletedAt: true, createdAt: true,
        _count: { select: { bookings: true, groupMemberships: true } },
      },
    }),
    db.customer.count({ where }),
    Promise.all([
      db.customer.count({ where: { anonymizedAt: null } }),
      db.customer.count({ where: subscribedWhere }),
      db.customer.count({ where: { anonymizedAt: null, groupMemberships: { some: {} } } }),
      db.customer.count({ where: { anonymizedAt: null, bookings: { some: {} } } }),
    ]),
  ]);
  return {
    customers: rows.map((c) => ({
      id: c.id,
      name: customerName(c),
      username: c.username,
      phone: c.phone,
      phoneVerified: c.phoneVerified,
      subscribed: c.marketingConsent && !c.botBlockedAt,
      botBlocked: Boolean(c.botBlockedAt),
      source: c.source,
      profileCompleted: Boolean(c.profileCompletedAt),
      bookings: c._count.bookings,
      inGroup: c._count.groupMemberships > 0,
      createdAt: c.createdAt,
    })),
    total,
    pageSize: PAGE_SIZE,
    counts: { all: counts[0], subscribed: counts[1], group: counts[2], bookings: counts[3] },
  };
}

export async function getCustomerCard(actor: Actor, id: string) {
  await authorize(actor, Permission.CUSTOMERS_VIEW, "customers.view");
  const customerId = parseInput(z.uuid(), id);
  const db = getPrisma();
  const c = await db.customer.findUnique({
    where: { id: customerId },
    include: {
      groupMemberships: { include: { group: { select: { title: true } } }, orderBy: { updatedAt: "desc" } },
      bookings: {
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          id: true, number: true, kind: true, status: true, paymentStatus: true, startDate: true, endDate: true, pickupAt: true,
          returnAt: true, totalDue: true, contactName: true, contactPhone: true, deliveryMethod: true, createdAt: true,
          delivery: {
            select: {
              recipientName: true, recipientPhone: true, city: true, warehouse: true, parcelWeightG: true, parcelSeats: true,
              waybills: { where: { isActive: true, direction: "OUTBOUND" }, select: { number: true }, take: 1 },
            },
          },
        },
      },
    },
  });
  if (!c || c.anonymizedAt) throw new DomainError("NOT_FOUND", "Customer not found");
  const consentHistory = await db.auditLog.findMany({
    where: { entityType: "Customer", entityId: c.id, action: { in: ["customer.marketing_consent", "customer.marketing_opt_out"] } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { action: true, createdAt: true, data: true },
  });
  const finance = hasPermission(actor, Permission.FINANCE);
  // Already filled from the checkout data (D-074): the client card shows it ready, like «Дані з оформлення».
  const ttnCard = hasPermission(actor, Permission.BOOKINGS_MANAGE) ? await customerTtnCard(c.id) : null;
  return {
    ttnCard,
    customer: {
      id: c.id,
      name: customerName(c),
      profileFirstName: c.profileFirstName,
      profileLastName: c.profileLastName,
      telegramName: [c.firstName, c.lastName].filter(Boolean).join(" ") || null,
      username: c.username,
      phone: c.phone,
      phoneVerified: c.phoneVerified,
      // A phone from bookings helps when the questionnaire was skipped.
      bookingPhone: c.phone ? null : (c.bookings.find((b) => b.contactPhone)?.contactPhone ?? null),
      marketingConsent: c.marketingConsent,
      marketingConsentAt: c.marketingConsentAt,
      botBlockedAt: c.botBlockedAt,
      source: c.source,
      profileCompletedAt: c.profileCompletedAt,
      locale: c.locale,
      createdAt: c.createdAt,
    },
    groups: c.groupMemberships.map((m) => ({ title: m.group.title, status: m.status, joinedAt: m.joinedAt, leftAt: m.leftAt })),
    /**
     * What the customer typed at checkout («Ваші дані», D-066) in the latest order: contacts and the Nova
     * Poshta recipient — the same data the order, the admin bot and the TTN card use (D-074).
     */
    checkout: (() => {
      const last = c.bookings[0];
      if (!last) return null;
      const np = last.deliveryMethod === "NOVA_POSHTA" ? last.delivery : null;
      return {
        number: last.number, at: last.createdAt, contactName: last.contactName, contactPhone: last.contactPhone, deliveryMethod: last.deliveryMethod,
        recipient: np ? { name: np.recipientName, phone: np.recipientPhone, city: np.city, warehouse: np.warehouse } : null,
      };
    })(),
    bookings: c.bookings.map(({ delivery, ...b }) => {
      const np = b.deliveryMethod === "NOVA_POSHTA" && delivery;
      return {
        ...b,
        totalDue: finance ? b.totalDue : null,
        /** The TTN card of a Nova Poshta order: its number, and whether recipient and parcel are filled in. */
        ttn: np
          ? {
              number: delivery.waybills[0]?.number ?? null,
              filled: Boolean(delivery.recipientName && delivery.recipientPhone && delivery.city && delivery.warehouse && delivery.parcelWeightG && delivery.parcelSeats),
            }
          : null,
      };
    }),
    consentHistory: consentHistory.map((h) => ({
      consent: h.action === "customer.marketing_consent",
      at: h.createdAt,
      via: (h.data as { via?: string } | null)?.via ?? null,
    })),
  };
}
