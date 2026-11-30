import type { StaffRole } from "@/generated/prisma/enums";
import { DomainError } from "@/server/errors";
import { getPrisma } from "@/server/db/client";
import { actorId, type Actor } from "./actor";

/** Permission catalogue. Role defaults below; the owner may grant extra ones (D-021). */
export const Permission = {
  BOOKINGS_MANAGE: "bookings.manage",
  INVENTORY_MANAGE: "inventory.manage",
  CATALOG_MANAGE: "catalog.manage",
  PAYMENTS_RECORD: "payments.record",
  FINANCE: "finance",
  SETTINGS_MANAGE: "settings.manage",
  STAFF_MANAGE: "staff.manage",
  /** Customer base: list, contacts, consent, bookings (stage 6C) — owner by default. */
  CUSTOMERS_VIEW: "customers.view",
  /** Broadcasts to subscribed customers (stage 6C) — owner by default. */
  BROADCAST: "broadcast.send",
} as const;
export type Permission = (typeof Permission)[keyof typeof Permission];

const ROLE_PERMISSIONS: Record<StaffRole, readonly Permission[]> = {
  OWNER: Object.values(Permission),
  STAFF: [Permission.BOOKINGS_MANAGE, Permission.INVENTORY_MANAGE, Permission.PAYMENTS_RECORD],
};

export function staffHasPermission(
  role: StaffRole,
  granted: readonly string[],
  permission: Permission,
): boolean {
  return ROLE_PERMISSIONS[role].includes(permission) || granted.includes(permission);
}

export function hasPermission(actor: Actor, permission: Permission): boolean {
  if (actor.type === "SYSTEM") return true;
  if (actor.type !== "STAFF") return false;
  return staffHasPermission(actor.role, actor.permissions, permission);
}

/**
 * Throws FORBIDDEN unless the actor holds the permission. Denials are written to the
 * audit log outside of any business transaction, so they survive the rollback.
 */
export async function authorize(actor: Actor, permission: Permission, action: string): Promise<void> {
  if (hasPermission(actor, permission)) return;
  await getPrisma().auditLog.create({
    data: {
      actorType: actor.type,
      actorId: actorId(actor),
      action,
      success: false,
      data: { reason: "forbidden", permission },
    },
  });
  throw new DomainError("FORBIDDEN", `Action ${action} requires permission ${permission}`);
}
