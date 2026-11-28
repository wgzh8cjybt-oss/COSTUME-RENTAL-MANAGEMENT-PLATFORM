import { z } from "zod";
import { getPrisma } from "@/server/db/client";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { parseInput } from "@/server/validation";

/**
 * Staff allowlist (SPEC §15, §20): a Telegram ID is trusted only if an active StaffUser
 * row exists. Knowing a bot command gives no rights. Denials are audited.
 */
export async function authenticateStaff(telegramId: bigint, context: string): Promise<Actor> {
  const db = getPrisma();
  const staff = await db.staffUser.findUnique({ where: { telegramId } });
  if (!staff || !staff.isActive) {
    await db.auditLog.create({
      data: {
        actorType: "SYSTEM", action: "auth.staff_denied", success: false,
        data: { telegramId: telegramId.toString(), context },
      },
    });
    throw new DomainError("FORBIDDEN", "Not an authorized staff member");
  }
  return { type: "STAFF", staffId: staff.id, role: staff.role, permissions: staff.permissions };
}

/** Creates the owner from OWNER_TELEGRAM_ID on first start (idempotent). */
export async function bootstrapOwner(telegramIdRaw = process.env.OWNER_TELEGRAM_ID, name = "Owner") {
  if (!telegramIdRaw) return null;
  const telegramId = BigInt(parseInput(z.string().regex(/^\d{3,20}$/), telegramIdRaw));
  return getPrisma().staffUser.upsert({
    where: { telegramId },
    create: { telegramId, name, role: "OWNER" },
    update: {},
  });
}

export const addStaffInput = z.object({
  telegramId: z.string().regex(/^\d{3,20}$/),
  name: z.string().trim().min(1).max(120),
  role: z.enum(["OWNER", "STAFF"]).default("STAFF"),
  permissions: z.array(z.enum(Object.values(Permission) as [string, ...string[]])).default([]),
});

export async function addStaff(actor: Actor, raw: z.input<typeof addStaffInput>) {
  const input = parseInput(addStaffInput, raw);
  await authorize(actor, Permission.STAFF_MANAGE, "staff.add");
  const db = getPrisma();
  const staff = await db.staffUser.upsert({
    where: { telegramId: BigInt(input.telegramId) },
    create: { telegramId: BigInt(input.telegramId), name: input.name, role: input.role, permissions: input.permissions },
    update: { name: input.name, role: input.role, permissions: input.permissions, isActive: true },
  });
  await audit(db, actor, "staff.add", { type: "StaffUser", id: staff.id }, { role: input.role, permissions: input.permissions });
  return staff;
}

export async function deactivateStaff(actor: Actor, raw: { staffId: string }) {
  const { staffId } = parseInput(z.object({ staffId: z.uuid() }), raw);
  await authorize(actor, Permission.STAFF_MANAGE, "staff.deactivate");
  const db = getPrisma();
  await db.staffUser.update({ where: { id: staffId }, data: { isActive: false } });
  await audit(db, actor, "staff.deactivate", { type: "StaffUser", id: staffId });
}
