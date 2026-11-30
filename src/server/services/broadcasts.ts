import { z } from "zod";
import type { BroadcastSegment, Prisma } from "@/generated/prisma/client";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { getPrisma } from "@/server/db/client";
import { isUniqueViolation, withTransaction } from "@/server/db/tx";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { subscribedWhere } from "./customers";
import { Template } from "./notifications";

/**
 * Broadcasts to subscribed customers (stage 6C, D-058). Only people who gave consent, can be reached
 * in Telegram and did not erase their data receive it. Each message carries an «unsubscribe» button.
 * Delivery: one outbox row per recipient (dedupe key → never twice), sent by the worker after the
 * transactional notifications, within Telegram's limits.
 */
export const SEGMENTS = ["SUBSCRIBERS", "SUBSCRIBERS_WITH_BOOKINGS", "SUBSCRIBERS_FROM_GROUP"] as const satisfies readonly BroadcastSegment[];

function recipientsWhere(segment: BroadcastSegment): Prisma.CustomerWhereInput {
  if (segment === "SUBSCRIBERS_WITH_BOOKINGS") return { AND: [subscribedWhere, { bookings: { some: {} } }] };
  if (segment === "SUBSCRIBERS_FROM_GROUP") return { AND: [subscribedWhere, { groupMemberships: { some: {} } }] };
  return subscribedWhere;
}

/** Telegram allows 4096 characters per message; leave room for HTML escaping. */
export const MAX_BROADCAST_LENGTH = 3500;

const createInput = z.object({
  text: z.string().trim().min(1).max(MAX_BROADCAST_LENGTH),
  segment: z.enum(SEGMENTS),
  withCatalogButton: z.boolean().default(true),
  idempotencyKey: z.string().min(8).max(100),
});

export async function countRecipients(actor: Actor): Promise<Record<BroadcastSegment, number>> {
  await authorize(actor, Permission.BROADCAST, "broadcast.count");
  const db = getPrisma();
  const counts = await Promise.all(SEGMENTS.map((s) => db.customer.count({ where: recipientsWhere(s) })));
  return Object.fromEntries(SEGMENTS.map((s, i) => [s, counts[i]!])) as Record<BroadcastSegment, number>;
}

/** Creates the broadcast and queues one message per recipient. A repeated request returns the first one. */
export async function createBroadcast(actor: Actor, raw: unknown) {
  await authorize(actor, Permission.BROADCAST, "broadcast.create");
  if (actor.type !== "STAFF") throw new DomainError("FORBIDDEN", "Broadcasts are sent by staff");
  const input = parseInput(createInput, raw);
  const db = getPrisma();
  const existing = await db.broadcast.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) return { broadcast: existing, duplicate: true };
  try {
    const broadcast = await withTransaction(async (tx) => {
      const recipients = await tx.customer.findMany({ where: recipientsWhere(input.segment), select: { id: true } });
      if (recipients.length === 0) throw new DomainError("VALIDATION", "No subscribed recipients for this segment", { reason: "no_recipients" });
      const b = await tx.broadcast.create({
        data: {
          idempotencyKey: input.idempotencyKey,
          createdById: actor.staffId,
          text: input.text,
          withCatalogButton: input.withCatalogButton,
          segment: input.segment,
          recipients: recipients.length,
        },
      });
      await tx.notification.createMany({
        data: recipients.map((r) => ({
          dedupeKey: `${Template.BROADCAST}:${b.id}:${r.id}`,
          channel: "TELEGRAM_CLIENT_BOT" as const,
          customerId: r.id,
          broadcastId: b.id,
          templateKey: Template.BROADCAST,
          payload: {},
        })),
        skipDuplicates: true,
      });
      await tx.auditLog.create({
        data: {
          actorType: "STAFF", actorId: actor.staffId, action: "broadcast.create", entityType: "Broadcast", entityId: b.id,
          data: { segment: input.segment, recipients: recipients.length },
        },
      });
      return b;
    });
    return { broadcast, duplicate: false };
  } catch (error) {
    // Two identical requests at the same moment: the second one returns the first broadcast.
    if (isUniqueViolation(error)) {
      const b = await db.broadcast.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (b) return { broadcast: b, duplicate: true };
    }
    throw error;
  }
}

/** History with delivery statistics (from the outbox rows). */
export async function listBroadcasts(actor: Actor) {
  await authorize(actor, Permission.BROADCAST, "broadcast.list");
  const db = getPrisma();
  const broadcasts = await db.broadcast.findMany({
    orderBy: { createdAt: "desc" },
    take: 30,
    include: { createdBy: { select: { name: true } } },
  });
  const stats = broadcasts.length
    ? await db.notification.groupBy({
        by: ["broadcastId", "status"],
        where: { broadcastId: { in: broadcasts.map((b) => b.id) } },
        _count: { _all: true },
      })
    : [];
  return broadcasts.map((b) => {
    const s = { sent: 0, failed: 0, pending: 0, cancelled: 0 };
    for (const row of stats.filter((r) => r.broadcastId === b.id)) {
      if (row.status === "SENT") s.sent += row._count._all;
      else if (row.status === "FAILED") s.failed += row._count._all;
      else if (row.status === "CANCELLED") s.cancelled += row._count._all;
      else s.pending += row._count._all;
    }
    return {
      id: b.id, text: b.text, segment: b.segment, withCatalogButton: b.withCatalogButton, recipients: b.recipients,
      createdAt: b.createdAt, createdBy: b.createdBy.name, stats: s,
    };
  });
}
