import type { UnitState } from "@/generated/prisma/enums";
import type { Tx } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { DomainError } from "@/server/errors";

/** Changes a unit's physical state and appends the history row (SPEC §5). */
export async function setUnitState(
  tx: Tx,
  unitId: string,
  to: UnitState,
  actor: Actor,
  opts: { reason?: string; comment?: string; readyAt?: Date | null; now?: Date } = {},
): Promise<UnitState> {
  const unit = await tx.costumeUnit.findUnique({ where: { id: unitId }, select: { state: true } });
  if (!unit) throw new DomainError("NOT_FOUND", `Unit ${unitId} not found`);
  if (unit.state === "RETIRED" && to !== "RETIRED") {
    throw new DomainError("CONFLICT", "A retired unit cannot change state");
  }
  await tx.costumeUnit.update({
    where: { id: unitId },
    data: {
      state: to,
      ...(opts.readyAt !== undefined ? { readyAt: opts.readyAt } : {}),
      ...(to === "RETIRED" ? { retiredAt: opts.now ?? new Date() } : {}),
    },
  });
  if (unit.state !== to) {
    await tx.unitStateHistory.create({
      data: {
        unitId,
        fromState: unit.state,
        toState: to,
        actorType: actor.type,
        actorId: actorId(actor),
        reason: opts.reason,
        comment: opts.comment,
      },
    });
  }
  return unit.state;
}
