import type { StaffRole } from "@/generated/prisma/enums";

/** Who performs an operation. Every service call receives an actor. */
export type Actor =
  | { type: "SYSTEM"; reason?: string }
  | { type: "CUSTOMER"; customerId: string }
  | { type: "STAFF"; staffId: string; role: StaffRole; permissions: readonly string[] };

export const SYSTEM_ACTOR: Actor = { type: "SYSTEM" };

export function actorId(actor: Actor): string | null {
  if (actor.type === "CUSTOMER") return actor.customerId;
  if (actor.type === "STAFF") return actor.staffId;
  return null;
}
