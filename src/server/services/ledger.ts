import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { DepositStatus, LedgerEntryType, MoneyMethod, PaymentStatus } from "@/generated/prisma/enums";
import { withTransaction, type Tx } from "@/server/db/tx";
import { getPrisma } from "@/server/db/client";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { notifyCustomer, Template } from "./notifications";
import { parseInput } from "@/server/validation";

/**
 * Immutable financial journal (SPEC §11). Statuses of payment and deposit are derived
 * from entries; a deposit is a liability and never counts as rent revenue.
 */

type EntryLike = { id: string; type: LedgerEntryType; amount: number; reversesEntryId: string | null };

export type Balances = {
  charged: number;
  rentCharged: number;
  /** Price of sold units (purchase orders, D-066). */
  saleCharged: number;
  feesCharged: number;
  deliveryCharged: number;
  penaltyCharged: number;
  adjustments: number;
  paid: number;
  refunded: number;
  netPaid: number;
  depositReceived: number;
  depositRefunded: number;
  depositWithheld: number;
  depositHeld: number;
  expenses: number;
};

/**
 * Sums the journal. A REVERSAL negates the entry it points to; `lookupOnly` entries are used
 * to resolve reversal targets outside the summed set (e.g. a period report) and are not summed.
 */
export function computeBalances(entries: EntryLike[], lookupOnly: EntryLike[] = []): Balances {
  const b: Balances = {
    charged: 0, rentCharged: 0, saleCharged: 0, feesCharged: 0, deliveryCharged: 0, penaltyCharged: 0, adjustments: 0,
    paid: 0, refunded: 0, netPaid: 0,
    depositReceived: 0, depositRefunded: 0, depositWithheld: 0, depositHeld: 0, expenses: 0,
  };
  const byId = new Map([...lookupOnly, ...entries].map((e) => [e.id, e]));
  for (const entry of entries) {
    let type = entry.type;
    let amount = entry.amount;
    if (entry.type === "REVERSAL") {
      const original = entry.reversesEntryId ? byId.get(entry.reversesEntryId) : undefined;
      if (!original) continue;
      type = original.type;
      amount = -original.amount;
    }
    switch (type) {
      case "RENT_CHARGE": b.rentCharged += amount; b.charged += amount; break;
      case "SALE_CHARGE": b.saleCharged += amount; b.charged += amount; break;
      case "FEE_CHARGE": b.feesCharged += amount; b.charged += amount; break;
      case "DELIVERY_CHARGE": b.deliveryCharged += amount; b.charged += amount; break;
      case "PENALTY_CHARGE": b.penaltyCharged += amount; b.charged += amount; break;
      case "CHARGE_ADJUSTMENT": b.adjustments += amount; b.charged += amount; break;
      case "PAYMENT": b.paid += amount; break;
      case "CUSTOMER_REFUND": b.refunded += amount; break;
      case "DEPOSIT_RECEIVED": b.depositReceived += amount; break;
      case "DEPOSIT_REFUND": b.depositRefunded += amount; break;
      case "DEPOSIT_WITHHOLD": b.depositWithheld += amount; break;
      case "EXPENSE": b.expenses += amount; break;
      case "REVERSAL": break;
    }
  }
  b.netPaid = b.paid - b.refunded;
  b.depositHeld = b.depositReceived - b.depositRefunded - b.depositWithheld;
  return b;
}

export function derivePaymentStatus(b: Balances): PaymentStatus {
  if (b.refunded > 0 && b.netPaid <= 0) return "REFUNDED";
  if (b.netPaid <= 0) return "UNPAID";
  if (b.netPaid >= b.charged) return "PAID";
  return "PARTIALLY_PAID";
}

/** See D-026 for the combined refund + withhold case. */
export function deriveDepositStatus(b: Balances): DepositStatus {
  if (b.depositReceived <= 0) return "NOT_PAID";
  if (b.depositRefunded === 0 && b.depositWithheld === 0) return "PAID";
  if (b.depositHeld <= 0 && b.depositWithheld === 0) return "REFUNDED";
  if (b.depositWithheld > 0 && b.depositRefunded === 0) return "WITHHELD";
  return "PARTIALLY_REFUNDED";
}

export type LockedBooking = {
  id: string;
  number: string;
  customerId: string;
  status: string;
  depositAmount: number;
  holdExpiresAt: Date | null;
};

export async function lockBooking(tx: Tx, bookingId: string): Promise<LockedBooking> {
  const rows = await tx.$queryRaw<LockedBooking[]>`
    SELECT id::text AS id, number, "customerId"::text AS "customerId", status::text AS status,
           "depositAmount", "holdExpiresAt"
    FROM "Booking" WHERE id = ${bookingId}::uuid FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new DomainError("NOT_FOUND", `Booking ${bookingId} not found`);
  return row;
}

/** Recomputes payment / deposit status from the journal; any payment ends the unpaid hold. */
export async function refreshMoneyStatus(tx: Tx, bookingId: string): Promise<Balances> {
  const entries = await tx.ledgerEntry.findMany({
    where: { bookingId },
    select: { id: true, type: true, amount: true, reversesEntryId: true },
  });
  const balances = computeBalances(entries);
  await tx.booking.update({
    where: { id: bookingId },
    data: {
      paymentStatus: derivePaymentStatus(balances),
      depositStatus: deriveDepositStatus(balances),
      ...(balances.netPaid > 0 ? { holdExpiresAt: null } : {}),
    },
  });
  return balances;
}

export async function postEntry(
  tx: Tx,
  actor: Actor,
  data: Omit<Prisma.LedgerEntryUncheckedCreateInput, "actorType" | "actorId">,
) {
  return tx.ledgerEntry.create({ data: { ...data, actorType: actor.type, actorId: actorId(actor) } });
}

const amountSchema = z.int().positive();
const methodSchema = z.enum(["CASH", "CARD_TRANSFER", "OTHER"]);
const baseInput = z.object({
  bookingId: z.uuid(),
  amount: amountSchema,
  comment: z.string().max(1000).optional(),
  idempotencyKey: z.string().min(8).max(100).optional(),
  occurredAt: z.date().optional(),
});

type OpResult = { entryId: string; balances: Balances; replayed: boolean };

/** Shared skeleton: authorize → lock booking → idempotency → validate → post → refresh → audit. */
async function ledgerOperation(
  actor: Actor,
  permission: Permission,
  action: string,
  input: z.infer<typeof baseInput>,
  build: (ctx: { tx: Tx; booking: LockedBooking; balances: Balances }) => Promise<
    Omit<Prisma.LedgerEntryUncheckedCreateInput, "actorType" | "actorId" | "bookingId" | "idempotencyKey">
  >,
  after?: (ctx: { tx: Tx; booking: LockedBooking; entryId: string; balances: Balances }) => Promise<void>,
): Promise<OpResult> {
  await authorize(actor, permission, action);
  return withTransaction(async (tx) => {
    const booking = await lockBooking(tx, input.bookingId);
    if (input.idempotencyKey) {
      const existing = await tx.ledgerEntry.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (existing) {
        if (existing.bookingId !== booking.id) throw new DomainError("CONFLICT", "Idempotency key reused");
        const balances = await refreshMoneyStatus(tx, booking.id);
        return { entryId: existing.id, balances, replayed: true };
      }
    }
    const before = computeBalances(
      await tx.ledgerEntry.findMany({
        where: { bookingId: booking.id },
        select: { id: true, type: true, amount: true, reversesEntryId: true },
      }),
    );
    const data = await build({ tx, booking, balances: before });
    const entry = await postEntry(tx, actor, {
      ...data,
      bookingId: booking.id,
      idempotencyKey: input.idempotencyKey ?? null,
      occurredAt: input.occurredAt ?? new Date(),
    });
    const balances = await refreshMoneyStatus(tx, booking.id);
    await audit(tx, actor, action, { type: "Booking", id: booking.id }, {
      entryId: entry.id, type: entry.type, amount: entry.amount,
    });
    await after?.({ tx, booking, entryId: entry.id, balances });
    return { entryId: entry.id, balances, replayed: false };
  });
}

function assertNotCancelled(booking: LockedBooking) {
  if (booking.status === "CANCELLED") throw new DomainError("CONFLICT", "Booking is cancelled");
}

export const recordPaymentInput = baseInput.extend({ method: methodSchema });

/** Staff confirms a rent payment received manually (cash / card transfer). */
export async function recordPayment(actor: Actor, raw: z.input<typeof recordPaymentInput>) {
  const input = parseInput(recordPaymentInput, raw);
  return ledgerOperation(actor, Permission.PAYMENTS_RECORD, "ledger.payment", input, async ({ booking }) => {
    assertNotCancelled(booking);
    return { type: "PAYMENT", amount: input.amount, method: input.method, comment: input.comment };
  }, async ({ tx, booking, entryId }) => {
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.PAYMENT_CONFIRMED,
      eventKey: entryId, payload: { number: booking.number, amount: input.amount },
    });
  });
}

export async function recordDepositReceived(actor: Actor, raw: z.input<typeof recordPaymentInput>) {
  const input = parseInput(recordPaymentInput, raw);
  return ledgerOperation(actor, Permission.PAYMENTS_RECORD, "ledger.deposit_received", input, async ({ booking }) => {
    assertNotCancelled(booking);
    return { type: "DEPOSIT_RECEIVED", amount: input.amount, method: input.method, comment: input.comment };
  }, async ({ tx, booking, entryId }) => {
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.DEPOSIT_RECEIVED,
      eventKey: entryId, payload: { number: booking.number, amount: input.amount },
    });
  });
}

/**
 * «Завдаток отримано» (D-063): one amount received when ordering, counted towards the order — first the
 * unpaid rent and charges (PAYMENT), the rest towards the deposit (DEPOSIT_RECEIVED; a liability, not
 * revenue). Two journal rows under one idempotency key; the customer gets one confirmation.
 */
export async function recordPrepayment(actor: Actor, raw: z.input<typeof recordPaymentInput>) {
  const input = parseInput(recordPaymentInput, raw);
  await authorize(actor, Permission.PAYMENTS_RECORD, "ledger.prepayment");
  const key = input.idempotencyKey ?? randomUUID();
  return withTransaction(async (tx) => {
    const booking = await lockBooking(tx, input.bookingId);
    const replay = await findOrderPayment(tx, booking.id, key);
    if (replay) return { balances: await refreshMoneyStatus(tx, booking.id), replayed: true, rentPart: replay.rentPart, depositPart: replay.depositPart };
    assertNotCancelled(booking);
    const posted = await postOrderPayment(tx, actor, booking, {
      amount: input.amount, method: input.method, key, reason: "prepayment", comment: input.comment ?? "Передоплата", occurredAt: input.occurredAt,
    });
    const balances = await refreshMoneyStatus(tx, booking.id);
    await audit(tx, actor, "ledger.prepayment", { type: "Booking", id: booking.id }, { amount: input.amount, ...posted });
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.PAYMENT_CONFIRMED,
      eventKey: posted.entryIds[0]!, payload: { number: booking.number, amount: input.amount },
    });
    return { balances, replayed: false, rentPart: posted.rentPart, depositPart: posted.depositPart };
  });
}

const orderPaymentKeys = (key: string) => ({ rent: `${key}:rent`, dep: `${key}:dep` });

/** An order payment already posted under this key (idempotent replay), or null. */
export async function findOrderPayment(tx: Tx, bookingId: string, key: string) {
  const keys = orderPaymentKeys(key);
  const existing = await tx.ledgerEntry.findMany({ where: { idempotencyKey: { in: [keys.rent, keys.dep] } } });
  if (existing.length === 0) return null;
  if (existing.some((e) => e.bookingId !== bookingId)) throw new DomainError("CONFLICT", "Idempotency key reused");
  const part = (k: string) => existing.find((e) => e.idempotencyKey === k)?.amount ?? 0;
  return { rentPart: part(keys.rent), depositPart: part(keys.dep), entryIds: existing.map((e) => e.id) };
}

/**
 * Money received for an order (D-063, D-064): first the unpaid rent and charges (PAYMENT), the rest
 * towards the deposit (DEPOSIT_RECEIVED — a liability, not revenue). Call under the booking lock;
 * the caller refreshes statuses, audits and notifies.
 */
export async function postOrderPayment(
  tx: Tx,
  actor: Actor,
  booking: LockedBooking,
  p: { amount: number; method: MoneyMethod; key: string; reason: string; comment?: string; occurredAt?: Date },
) {
  const keys = orderPaymentKeys(p.key);
  const before = computeBalances(
    await tx.ledgerEntry.findMany({ where: { bookingId: booking.id }, select: { id: true, type: true, amount: true, reversesEntryId: true } }),
  );
  const rentPart = Math.min(p.amount, Math.max(0, before.charged - before.netPaid));
  const depositPart = p.amount - rentPart;
  const common = { bookingId: booking.id, method: p.method, reason: p.reason, comment: p.comment ?? null, occurredAt: p.occurredAt ?? new Date() };
  const entryIds: string[] = [];
  if (rentPart > 0) entryIds.push((await postEntry(tx, actor, { ...common, type: "PAYMENT", amount: rentPart, idempotencyKey: keys.rent })).id);
  if (depositPart > 0) entryIds.push((await postEntry(tx, actor, { ...common, type: "DEPOSIT_RECEIVED", amount: depositPart, idempotencyKey: keys.dep })).id);
  return { rentPart, depositPart, entryIds };
}

/** What is still to be received of the order's «завдаток» (D-063): payments and deposit both count. */
export function prepaymentDue(prepaymentAmount: number, b: Pick<Balances, "netPaid" | "depositReceived">): number {
  return Math.max(0, prepaymentAmount - Math.max(0, b.netPaid) - Math.max(0, b.depositReceived));
}

export const refundDepositInput = baseInput.extend({ method: methodSchema, reason: z.string().max(500).optional() });

/** Full or partial deposit refund. Cannot exceed the deposit currently held. */
export async function refundDeposit(actor: Actor, raw: z.input<typeof refundDepositInput>) {
  const input = parseInput(refundDepositInput, raw);
  return ledgerOperation(actor, Permission.FINANCE, "ledger.deposit_refund", input, async ({ balances }) => {
    if (input.amount > balances.depositHeld) {
      throw new DomainError("AMOUNT_EXCEEDS_BALANCE", "Refund exceeds the deposit held", {
        held: balances.depositHeld,
      });
    }
    return { type: "DEPOSIT_REFUND", amount: input.amount, method: input.method, reason: input.reason, comment: input.comment };
  }, async ({ tx, booking, entryId }) => {
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.DEPOSIT_REFUNDED,
      eventKey: entryId, payload: { number: booking.number, amount: input.amount },
    });
  });
}

export const withholdDepositInput = baseInput.extend({ reason: z.string().min(3).max(500) });

/** Withholding (e.g. damage). The reason is mandatory; the amount is not rent revenue. */
export async function withholdDeposit(actor: Actor, raw: z.input<typeof withholdDepositInput>) {
  const input = parseInput(withholdDepositInput, raw);
  return ledgerOperation(actor, Permission.FINANCE, "ledger.deposit_withhold", input, async ({ balances }) => {
    if (input.amount > balances.depositHeld) {
      throw new DomainError("AMOUNT_EXCEEDS_BALANCE", "Withholding exceeds the deposit held", {
        held: balances.depositHeld,
      });
    }
    return { type: "DEPOSIT_WITHHOLD", amount: input.amount, reason: input.reason, comment: input.comment };
  }, async ({ tx, booking, entryId }) => {
    // The terms promise it (D-081, D-096): the customer learns the amount and the reason.
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.DEPOSIT_WITHHELD,
      eventKey: entryId, payload: { number: booking.number, amount: input.amount, reason: input.reason },
    });
  });
}

export const refundCustomerInput = baseInput.extend({ method: methodSchema, reason: z.string().min(3).max(500) });

export async function refundCustomer(actor: Actor, raw: z.input<typeof refundCustomerInput>) {
  const input = parseInput(refundCustomerInput, raw);
  return ledgerOperation(actor, Permission.FINANCE, "ledger.customer_refund", input, async ({ balances }) => {
    if (input.amount > balances.netPaid) {
      throw new DomainError("AMOUNT_EXCEEDS_BALANCE", "Refund exceeds the amount paid", { netPaid: balances.netPaid });
    }
    return { type: "CUSTOMER_REFUND", amount: input.amount, method: input.method, reason: input.reason, comment: input.comment };
  });
}

export const addChargeInput = baseInput.extend({
  type: z.enum(["FEE_CHARGE", "DELIVERY_CHARGE", "PENALTY_CHARGE"]),
  reason: z.string().min(3).max(500),
});

/** Extra charge. Delivery cost may be entered by staff; fees and penalties need FINANCE. */
export async function addCharge(actor: Actor, raw: z.input<typeof addChargeInput>) {
  const input = parseInput(addChargeInput, raw);
  const permission = input.type === "DELIVERY_CHARGE" ? Permission.PAYMENTS_RECORD : Permission.FINANCE;
  return ledgerOperation(actor, permission, "ledger.charge", input, async ({ booking }) => {
    assertNotCancelled(booking);
    return { type: input.type, amount: input.amount, reason: input.reason, comment: input.comment };
  });
}

export const reverseEntryInput = z.object({ entryId: z.uuid(), reason: z.string().min(3).max(500) });

/** Corrects a mistaken entry by posting a REVERSAL (the original stays in the journal). */
export async function reverseEntry(actor: Actor, raw: z.input<typeof reverseEntryInput>): Promise<OpResult> {
  const input = parseInput(reverseEntryInput, raw);
  await authorize(actor, Permission.FINANCE, "ledger.reverse");
  return withTransaction(async (tx) => {
    const original = await tx.ledgerEntry.findUnique({ where: { id: input.entryId }, include: { reversedBy: true } });
    if (!original) throw new DomainError("NOT_FOUND", "Ledger entry not found");
    if (original.type === "REVERSAL") throw new DomainError("CONFLICT", "A reversal cannot be reversed");
    if (original.reversedBy) throw new DomainError("CONFLICT", "Entry already reversed");
    if (original.bookingId) await lockBooking(tx, original.bookingId);
    const entry = await postEntry(tx, actor, {
      bookingId: original.bookingId, unitId: original.unitId, type: "REVERSAL", amount: original.amount,
      reversesEntryId: original.id, reason: input.reason,
    });
    const balances = original.bookingId
      ? await refreshMoneyStatus(tx, original.bookingId)
      : computeBalances([]);
    await audit(tx, actor, "ledger.reverse", { type: "LedgerEntry", id: original.id }, { reversalId: entry.id });
    return { entryId: entry.id, balances, replayed: false };
  });
}

/** Unit-level expense (cleaning, repair) for unit economics; not tied to a booking. */
export async function postUnitExpense(
  tx: Tx,
  actor: Actor,
  input: { unitId: string; amount: number; reason: string; bookingId?: string | null },
) {
  return postEntry(tx, actor, {
    unitId: input.unitId, bookingId: input.bookingId ?? null, type: "EXPENSE", amount: input.amount, reason: input.reason,
  });
}

export type FinanceSummary = {
  rentRevenue: number;
  fees: number;
  delivery: number;
  penalties: number;
  paymentsReceived: number;
  customerRefunds: number;
  depositsReceived: number;
  depositsRefunded: number;
  depositsWithheld: number;
  expenses: number;
};

/**
 * Financial summary for a period (SPEC §11): rent revenue, deposits and other flows are
 * kept apart; deposits never appear in revenue.
 */
export async function getFinanceSummary(actor: Actor, range: { from: Date; to: Date }): Promise<FinanceSummary> {
  await authorize(actor, Permission.FINANCE, "finance.summary");
  const entries = await getPrisma().ledgerEntry.findMany({
    where: { occurredAt: { gte: range.from, lt: range.to } },
    select: { id: true, type: true, amount: true, reversesEntryId: true },
  });
  // Reversals may point to entries outside the range: load those originals too.
  const missing = entries
    .filter((e) => e.reversesEntryId && !entries.some((x) => x.id === e.reversesEntryId))
    .map((e) => e.reversesEntryId!);
  const originals = missing.length
    ? await getPrisma().ledgerEntry.findMany({
        where: { id: { in: missing } },
        select: { id: true, type: true, amount: true, reversesEntryId: true },
      })
    : [];
  const resolved = computeBalances(entries, originals);
  return {
    rentRevenue: resolved.rentCharged + resolved.adjustments,
    fees: resolved.feesCharged,
    delivery: resolved.deliveryCharged,
    penalties: resolved.penaltyCharged,
    paymentsReceived: resolved.paid,
    customerRefunds: resolved.refunded,
    depositsReceived: resolved.depositReceived,
    depositsRefunded: resolved.depositRefunded,
    depositsWithheld: resolved.depositWithheld,
    expenses: resolved.expenses,
  };
}
