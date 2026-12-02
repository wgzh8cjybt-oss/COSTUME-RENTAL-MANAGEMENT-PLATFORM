import type { PaymentPurpose } from "@/generated/prisma/enums";
import { SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import { getPrisma } from "@/server/db/client";
import { withTransaction, type Db } from "@/server/db/tx";
import { DomainError } from "@/server/errors";
import { getMonobank, verifyMonobankWebhook, type MonoInvoiceStatus } from "@/server/integrations/monobank";
import { clientBotApi } from "@/server/integrations/telegram/bot-api";
import { parseInput } from "@/server/validation";
import { z } from "zod";
import { audit } from "./audit";
import { computeBalances, findOrderPayment, lockBooking, postOrderPayment, prepaymentDue, refreshMoneyStatus, type Balances } from "./ledger";
import { notifyCustomer, notifyStaff, Template } from "./notifications";

/**
 * Card payments in the Mini App through monobank acquiring (D-064). The customer pays what is due now:
 * the «завдаток» still to be received (D-063), otherwise the rest of the order (unpaid rent and charges,
 * then the deposit). The ledger gets the money once, when monobank reports `success` — by a signed
 * webhook or by the reconciliation in the worker. Refunds stay manual (owner).
 */
export const CARD_INVOICE_VALIDITY_SECONDS = 3600;
/** Statuses after which nothing can change any more for our purposes. */
const FINAL = new Set(["success", "failure", "reversed", "expired", "removed"]);

function appBaseUrl(): string | null {
  const base = process.env.APP_BASE_URL;
  return base && base.startsWith("https://") ? base.replace(/\/$/, "") : null;
}

/** Card payments work only with the acquiring token and a public HTTPS address for the webhook. */
export function cardPaymentsAvailable(): boolean {
  return Boolean(getMonobank()) && Boolean(appBaseUrl());
}

type DueSource = { status: string; prepaymentAmount: number; depositAmount: number };

/** What the customer can pay by card now, or null when nothing is due (or the order is closed). */
export function cardPaymentDue(b: DueSource, balances: Balances): { purpose: PaymentPurpose; amount: number } | null {
  if (b.status === "CANCELLED" || b.status === "COMPLETED") return null;
  const pre = prepaymentDue(b.prepaymentAmount, balances);
  if (pre > 0) return { purpose: "PREPAYMENT", amount: pre };
  const rest = Math.max(0, balances.charged - balances.netPaid) + Math.max(0, b.depositAmount - balances.depositReceived);
  return rest > 0 ? { purpose: "BALANCE", amount: rest } : null;
}

async function bookingBalances(db: Db, bookingId: string) {
  return computeBalances(
    await db.ledgerEntry.findMany({ where: { bookingId }, select: { id: true, type: true, amount: true, reversesEntryId: true } }),
  );
}

/** For the customer's order screen: the amount and purpose of a card payment, when one is possible. */
export async function cardPaymentFor(b: DueSource & { id: string }): Promise<{ purpose: PaymentPurpose; amount: number } | null> {
  if (!cardPaymentsAvailable()) return null;
  return cardPaymentDue(b, await bookingBalances(getPrisma(), b.id));
}

let botLink: string | null | undefined;
/** After paying, monobank sends the customer back to the client bot in Telegram. */
async function returnUrl(): Promise<string | undefined> {
  if (botLink === undefined) {
    try {
      const api = clientBotApi();
      const username = api ? await api.getUsername() : null;
      botLink = username ? `https://t.me/${username}` : null;
    } catch {
      botLink = null;
    }
  }
  return botLink ?? undefined;
}

export const startCardPaymentInput = z.object({ bookingId: z.uuid() });

/** The customer asks to pay by card: an invoice for what is due now (reused while it is fresh). */
export async function startCardPayment(actor: Actor, raw: z.input<typeof startCardPaymentInput>, opts: { now?: Date } = {}) {
  const { bookingId } = parseInput(startCardPaymentInput, raw);
  if (actor.type !== "CUSTOMER") throw new DomainError("FORBIDDEN", "Only the customer pays online");
  const api = getMonobank();
  const base = appBaseUrl();
  if (!api || !base) throw new DomainError("NOT_CONFIGURED", "Card payments are not set up");
  const now = opts.now ?? new Date();
  const back = await returnUrl();
  return withTransaction(async (tx) => {
    const locked = await lockBooking(tx, bookingId).catch(() => null);
    const booking = locked
      ? await tx.booking.findUnique({ where: { id: bookingId }, select: { id: true, number: true, customerId: true, status: true, prepaymentAmount: true, depositAmount: true } })
      : null;
    if (!booking || booking.customerId !== actor.customerId) throw new DomainError("NOT_FOUND", "Booking not found");
    const due = cardPaymentDue(booking, await bookingBalances(tx, booking.id));
    if (!due) throw new DomainError("VALIDATION", "Nothing to pay");

    // A fresh invoice for the same amount is reused (double taps, going back and forth).
    const freshSince = new Date(now.getTime() - (CARD_INVOICE_VALIDITY_SECONDS - 300) * 1000);
    const open = await tx.paymentIntent.findMany({ where: { bookingId, status: "created" }, orderBy: { createdAt: "desc" } });
    const reusable = open.find((i) => i.purpose === due.purpose && i.amount === due.amount && i.createdAt > freshSince);
    if (reusable) return { pageUrl: reusable.pageUrl, amount: reusable.amount, purpose: reusable.purpose, reused: true };
    // Older unpaid invoices are invalidated, so only the current amount can be paid.
    for (const stale of open) {
      await api.removeInvoice(stale.invoiceId).catch(() => undefined);
      await tx.paymentIntent.update({ where: { id: stale.id }, data: { status: "removed" } });
    }

    const what = due.purpose === "PREPAYMENT" ? "передоплата" : "оплата";
    const invoice = await api.createInvoice({
      amount: due.amount,
      reference: booking.number,
      destination: `Оренда костюмів, бронювання ${booking.number} — ${what}`,
      redirectUrl: back,
      webHookUrl: `${base}/api/payments/monobank/webhook`,
      validity: CARD_INVOICE_VALIDITY_SECONDS,
    });
    await tx.paymentIntent.create({
      data: { bookingId, invoiceId: invoice.invoiceId, pageUrl: invoice.pageUrl, purpose: due.purpose, amount: due.amount },
    });
    await audit(tx, actor, "payment.card_started", { type: "Booking", id: bookingId }, { invoiceId: invoice.invoiceId, amount: due.amount, purpose: due.purpose });
    return { pageUrl: invoice.pageUrl, amount: due.amount, purpose: due.purpose, reused: false };
  });
}

/**
 * Applies a provider status (webhook or reconciliation). Older updates than the last applied one are
 * ignored; `success` posts the money to the ledger once (idempotency key `mono:<invoiceId>`), even for
 * a cancelled order — the money was received, the owner decides about a refund.
 */
export async function applyCardPaymentStatus(st: MonoInvoiceStatus, source: "webhook" | "reconcile") {
  return withTransaction(async (tx) => {
    const found = await tx.paymentIntent.findUnique({ where: { invoiceId: st.invoiceId } });
    if (!found) return { applied: false as const, reason: "unknown-invoice" };
    const booking = await lockBooking(tx, found.bookingId);
    const intent = await tx.paymentIntent.findUniqueOrThrow({ where: { id: found.id } });
    const modified = st.modifiedDate ? new Date(st.modifiedDate) : null;
    if (intent.providerModifiedAt && modified && modified < intent.providerModifiedAt) return { applied: false as const, reason: "stale" };

    let recorded = false;
    if (st.status === "success" && !intent.recordedAt) {
      const key = `mono:${st.invoiceId}`;
      const posted = (await findOrderPayment(tx, booking.id, key)) ?? (await postOrderPayment(tx, SYSTEM_ACTOR, booking, {
        amount: st.amount, method: "ONLINE_CARD", key,
        reason: intent.purpose === "PREPAYMENT" ? "prepayment" : "online_payment", comment: `monobank ${st.invoiceId}`,
      }));
      await refreshMoneyStatus(tx, booking.id);
      await notifyCustomer(tx, {
        customerId: booking.customerId, bookingId: booking.id, template: Template.PAYMENT_CONFIRMED,
        eventKey: `card:${intent.id}`, payload: { number: booking.number, amount: st.amount },
      });
      await notifyStaff(tx, {
        bookingId: booking.id, template: Template.ADMIN_ONLINE_PAYMENT, eventKey: intent.id,
        payload: { number: booking.number, amount: st.amount, purpose: intent.purpose, rentPart: posted.rentPart, depositPart: posted.depositPart },
      });
      recorded = true;
    }
    await tx.paymentIntent.update({
      where: { id: intent.id },
      data: {
        status: st.status,
        failureReason: st.failureReason ?? null,
        providerModifiedAt: modified ?? intent.providerModifiedAt,
        ...(recorded ? { recordedAt: new Date() } : {}),
      },
    });
    await audit(tx, SYSTEM_ACTOR, "payment.card_status", { type: "Booking", id: booking.id }, {
      invoiceId: st.invoiceId, status: st.status, source, recorded,
    });
    return { applied: true as const, recorded };
  });
}

/** Signed webhook from monobank: verified against the provider's public key before anything else. */
export async function handleMonobankWebhook(rawBody: string, xSign: string | null) {
  const api = getMonobank();
  if (!api) throw new DomainError("NOT_CONFIGURED", "Card payments are not set up");
  if (!(await verifyMonobankWebhook(api, rawBody, xSign))) throw new DomainError("UNAUTHENTICATED", "Bad webhook signature");
  let body: MonoInvoiceStatus;
  try {
    body = JSON.parse(rawBody) as MonoInvoiceStatus;
  } catch {
    throw new DomainError("VALIDATION", "Body must be valid JSON");
  }
  if (typeof body?.invoiceId !== "string" || typeof body.status !== "string" || !Number.isInteger(body.amount)) {
    throw new DomainError("VALIDATION", "Unexpected webhook body");
  }
  return applyCardPaymentStatus(body, "webhook");
}

/**
 * Worker safety net: if a webhook was lost (monobank tries 3 times), the status is asked directly for
 * open invoices of the last day. Expired invoices are not sent as webhooks, so they are found here too.
 */
export async function reconcileCardPayments(now = new Date(), limit = 20): Promise<number> {
  const api = getMonobank();
  if (!api) return 0;
  const open = await getPrisma().paymentIntent.findMany({
    where: {
      status: { notIn: [...FINAL] },
      createdAt: { gt: new Date(now.getTime() - 26 * 3_600_000) },
      updatedAt: { lt: new Date(now.getTime() - 5 * 60_000) },
    },
    orderBy: { updatedAt: "asc" },
    take: limit,
  });
  let applied = 0;
  for (const intent of open) {
    try {
      const st = await api.invoiceStatus(intent.invoiceId);
      const res = await applyCardPaymentStatus(st, "reconcile");
      if (res.applied) applied++;
    } catch (error) {
      console.error(JSON.stringify({ worker: "card-payments", invoiceId: intent.invoiceId, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  return applied;
}
