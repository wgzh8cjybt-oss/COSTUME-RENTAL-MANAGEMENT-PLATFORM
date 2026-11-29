import { z } from "zod";
import { generatePassword, hashPassword, verifyPassword } from "@/server/auth/password";
import { withTransaction } from "@/server/db/tx";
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
  const staff = await db.staffUser.findUniqueOrThrow({ where: { id: staffId } });
  if (staff.role === "OWNER" && actor.type === "STAFF" && actor.staffId === staffId) {
    throw new DomainError("CONFLICT", "The owner cannot deactivate themselves");
  }
  // Deactivation also unbinds Telegram: access ends immediately.
  await db.staffUser.update({ where: { id: staffId }, data: { isActive: false, telegramId: null } });
  await audit(db, actor, "staff.deactivate", { type: "StaffUser", id: staffId });
}

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

const TRANSLIT: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "h", ґ: "g", д: "d", е: "e", є: "ie", ж: "zh", з: "z", и: "y", і: "i", ї: "i", й: "i",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch",
  ш: "sh", щ: "shch", ь: "", ю: "iu", я: "ia", ы: "y", э: "e", ё: "io", ъ: "",
};

function loginBase(name: string): string {
  const latin = name.toLowerCase().split("").map((c) => TRANSLIT[c] ?? c).join("");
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
  const current = await db.staffUser.findUniqueOrThrow({ where: { id: staffId } });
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

export async function listStaff(actor: Actor) {
  await authorize(actor, Permission.STAFF_MANAGE, "staff.list");
  return getPrisma().staffUser.findMany({ orderBy: [{ role: "asc" }, { createdAt: "asc" }] });
}
