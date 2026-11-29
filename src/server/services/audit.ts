import type { Prisma } from "@/generated/prisma/client";
import type { Db } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";

export async function audit(
  db: Db,
  actor: Actor,
  action: string,
  entity: { type: string; id?: string | null } | null,
  data?: Prisma.InputJsonValue,
): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: actor.type,
      actorId: actorId(actor),
      action,
      entityType: entity?.type ?? null,
      entityId: entity?.id ?? null,
      data,
    },
  });
}
