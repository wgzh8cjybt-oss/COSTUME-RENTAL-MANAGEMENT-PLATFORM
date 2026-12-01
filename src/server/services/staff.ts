import { z } from "zod";
import { generatePassword, hashPassword, verifyPassword } from "@/server/auth/password";
import { withTransaction } from "@/server/db/tx";
import { getPrisma } from "@/server/db/client";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { parseInput } from "@/server/validation";
import { transliterate } from "@/lib/translit";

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
  const staff = await db.staffUser.findUnique({ where: { id: staffId } });
  if (!staff || staff.deletedAt) throw new DomainError("NOT_FOUND", "Staff member not found");
  if (staff.role === "OWNER" && actor.type === "STAFF" && actor.staffId === staffId) {
    throw new DomainError("CONFLICT", "The owner cannot deactivate themselves");
  }
  // Deactivation also unbinds Telegram: access ends immediately.
  await db.staffUser.update({ where: { id: staffId }, data: { isActive: false, telegramId: null } });
  await audit(db, actor, "staff.deactivate", { type: "StaffUser", id: staffId });
}

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

function loginBase(name: string): string {
  const latin = transliterate(name);
  return latin.replace(/[^a-z0-9]+/g, "").slice(0, 20) || "staff";
}

export const createStaffInput = z.object({
  name: z.string().trim().min(2).max(80),
  role: z.enum(["OWNER", "STAFF"]).default("STAFF"),
  permissions: z.array(z.enum(Object.values(Permission) as [string, ...string[]])).default([]),
});

/**
 * Owner creates a staff account (D-048). Returns the login and a generated password ONCE;
 * only the scrypt hash is stored. The staff member enters them in the admin bot.
 */
export async function createStaffAccount(actor: Actor, raw: z.input<typeof createStaffInput>) {
  const input = parseInput(createStaffInput, raw);
  await authorize(actor, Permission.STAFF_MANAGE, "staff.create");
  const password = generatePassword();
  const passwordHash = await hashPassword(password);
  return withTransaction(async (tx) => {
    const base = loginBase(input.name);
    let login = base;
    for (let i = 2; await tx.staffUser.findUnique({ where: { login } }); i++) login = `${base}${i}`;
    const staff = await tx.staffUser.create({
      data: { name: input.name, role: input.role, permissions: input.permissions, login, passwordHash, passwordSetAt: new Date() },
    });
    await audit(tx, actor, "staff.create", { type: "StaffUser", id: staff.id }, { login, role: input.role, permissions: input.permissions });
    return { staffId: staff.id, login, password };
  });
}

/** New password; the Telegram binding is removed so the person must log in again. */
export async function resetStaffPassword(actor: Actor, raw: { staffId: string }) {
  const { staffId } = parseInput(z.object({ staffId: z.uuid() }), raw);
  await authorize(actor, Permission.STAFF_MANAGE, "staff.reset_password");
  const password = generatePassword();
  const db = getPrisma();
  const current = await db.staffUser.findUnique({ where: { id: staffId } });
  // A deleted person is not brought back by a new password: the owner creates a new account.
  if (!current || current.deletedAt) throw new DomainError("NOT_FOUND", "Staff member not found");
  const login = current.login ?? `${loginBase(current.name)}${current.id.slice(-4)}`;
  await db.staffUser.update({
    where: { id: staffId },
    data: {
      login, passwordHash: await hashPassword(password), passwordSetAt: new Date(),
      telegramId: null, failedLoginAttempts: 0, lockedUntil: null, isActive: true,
    },
  });
  await audit(db, actor, "staff.reset_password", { type: "StaffUser", id: staffId });
  return { login, password };
}

/**
 * Admin bot login: binds the Telegram account to the staff account on success.
 * 5 wrong passwords lock the account for 15 minutes; every attempt is audited.
 */
export async function loginStaff(telegramId: bigint, rawLogin: string, password: string, now = new Date()): Promise<Actor> {
  const db = getPrisma();
  const login = rawLogin.trim().toLowerCase();
  const staff = await db.staffUser.findUnique({ where: { login } });
  const deny = async (reason: string): Promise<never> => {
    await db.auditLog.create({
      data: {
        actorType: "SYSTEM", action: "auth.staff_login_failed", success: false, entityType: "StaffUser",
        entityId: staff?.id ?? null, data: { reason, telegramId: telegramId.toString() },
      },
    });
    throw new DomainError("UNAUTHENTICATED", "Wrong login or password", { reason });
  };
  if (!staff || !staff.isActive || !staff.passwordHash) return deny("unknown_or_inactive");
  if (staff.lockedUntil && staff.lockedUntil > now) return deny("locked");
  if (!(await verifyPassword(password, staff.passwordHash))) {
    const attempts = staff.failedLoginAttempts + 1;
    await db.staffUser.update({
      where: { id: staff.id },
      data:
        attempts >= MAX_FAILED_LOGINS
          ? { failedLoginAttempts: 0, lockedUntil: new Date(now.getTime() + LOCK_MINUTES * 60_000) }
          : { failedLoginAttempts: attempts },
    });
    return deny("wrong_password");
  }
  const other = await db.staffUser.findUnique({ where: { telegramId } });
  if (other && other.id !== staff.id) return deny("telegram_already_linked");
  const updated = await db.staffUser.update({
    where: { id: staff.id },
    data: { telegramId, failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: now },
  });
  await db.auditLog.create({
    data: { actorType: "STAFF", actorId: staff.id, action: "auth.staff_login", entityType: "StaffUser", entityId: staff.id },
  });
  return { type: "STAFF", staffId: updated.id, role: updated.role, permissions: updated.permissions };
}

/** Deleted people are not part of the team any more; their rows stay only for history (D-068). */
export async function listStaff(actor: Actor) {
  await authorize(actor, Permission.STAFF_MANAGE, "staff.list");
  return getPrisma().staffUser.findMany({ where: { deletedAt: null }, orderBy: [{ role: "asc" }, { createdAt: "asc" }] });
}

/** The owner from OWNER_TELEGRAM_ID: recreated on every start, so it cannot be deleted. */
function isMainOwner(staff: { role: string; telegramId: bigint | null }): boolean {
  const main = process.env.OWNER_TELEGRAM_ID;
  return staff.role === "OWNER" && !!main && staff.telegramId !== null && staff.telegramId.toString() === main;
}

/**
 * Who may delete whom (D-068): only a person with the OWNER role (a «staff.manage» grant is not
 * enough), never themselves and never the main owner from the server settings.
 */
export function canDeleteStaff(actor: Actor, staff: { id: string; role: string; telegramId: bigint | null; deletedAt: Date | null }): boolean {
  return actor.type === "STAFF" && actor.role === "OWNER" && actor.staffId !== staff.id && !staff.deletedAt && !isMainOwner(staff);
}

/**
 * Owner removes a person from the team for good (D-068), not only switches access off.
 * The row is kept (audit log, broadcasts, notifications and order history point to it), but
 * access ends at once: Telegram unbound, login and password erased (the login is free again),
 * extra permissions cleared. The team list no longer shows the person. Repeating is harmless.
 */
export async function deleteStaff(actor: Actor, raw: { staffId: string }, now = new Date()) {
  const { staffId } = parseInput(z.object({ staffId: z.uuid() }), raw);
  await authorize(actor, Permission.STAFF_MANAGE, "staff.delete");
  if (actor.type !== "STAFF" || actor.role !== "OWNER") {
    await getPrisma().auditLog.create({
      data: { actorType: actor.type, actorId: actorId(actor), action: "staff.delete", success: false, data: { reason: "owner_only" } },
    });
    throw new DomainError("FORBIDDEN", "Only the owner can delete staff members");
  }
  if (actor.staffId === staffId) throw new DomainError("CONFLICT", "The owner cannot delete themselves", { reason: "self" });
  return withTransaction(async (tx) => {
    const [staff] = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "StaffUser" WHERE "id" = ${staffId}::uuid FOR UPDATE`;
    if (!staff) throw new DomainError("NOT_FOUND", "Staff member not found");
    const current = await tx.staffUser.findUniqueOrThrow({ where: { id: staffId } });
    if (current.deletedAt) return { alreadyDeleted: true };
    if (isMainOwner(current)) throw new DomainError("CONFLICT", "The main owner cannot be deleted", { reason: "main_owner" });
    await tx.staffUser.update({
      where: { id: staffId },
      data: {
        deletedAt: now, isActive: false, telegramId: null, login: null, passwordHash: null, passwordSetAt: null,
        failedLoginAttempts: 0, lockedUntil: null, permissions: [],
      },
    });
    await audit(tx, actor, "staff.delete", { type: "StaffUser", id: staffId }, { name: current.name, login: current.login, role: current.role });
    return { alreadyDeleted: false };
  });
}
