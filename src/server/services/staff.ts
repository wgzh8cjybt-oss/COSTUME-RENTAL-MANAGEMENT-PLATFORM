import { z } from "zod";
import { generatePassword, hashPassword, verifyPassword } from "@/server/auth/password";
import { isUniqueViolation, withTransaction, type Tx } from "@/server/db/tx";
import { getPrisma } from "@/server/db/client";
import { actorId, SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { parseInput } from "@/server/validation";
import { transliterate } from "@/lib/translit";
import { normalizeUaPhone } from "@/lib/phone";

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

const USERNAME = /^[a-z][a-z0-9_]{3,31}$/;

/** «@Max_Koval», «https://t.me/max_koval», «max_koval» → «max_koval»; null when it is not a Telegram username. */
export function normalizeTelegramUsername(raw: string): string | null {
  const v = raw.trim().replace(/^(https?:\/\/)?(www\.)?(t\.me|telegram\.me)\//i, "").replace(/^@/, "").toLowerCase();
  return USERNAME.test(v) ? v : null;
}

/** Optional text: "" or null clears it, undefined leaves it as it is (an edit sends only what changed). */
const optionalText = (max: number) =>
  z.string().max(max).nullish().transform((v) => (v === undefined ? undefined : v === null || v.trim() === "" ? null : v.trim()));

/**
 * The person's card (owner 01.12.2026, D-089): the Telegram username and the position go into the welcome; the
 * phone, the address, the place of registration and the notes are for the owner only and are never sent.
 */
const profileFields = {
  telegramUsername: z.string().max(80).nullish().transform((v, ctx) => {
    if (v === undefined) return undefined;
    if (v === null || v.trim() === "") return null;
    const username = normalizeTelegramUsername(v);
    if (!username) {
      ctx.addIssue({ code: "custom", message: "Telegram username: latin letters, digits and _, 4–32 characters" });
      return z.NEVER;
    }
    return username;
  }),
  position: optionalText(80),
  phone: z.string().max(40).nullish().transform((v, ctx) => {
    if (v === undefined) return undefined;
    if (v === null || v.trim() === "") return null;
    const phone = normalizeUaPhone(v.trim());
    if (!phone) {
      ctx.addIssue({ code: "custom", message: "Expected a Ukrainian phone number (+380…)" });
      return z.NEVER;
    }
    return phone;
  }),
  homeAddress: optionalText(300),
  registrationAddress: optionalText(300),
  notes: optionalText(2000),
};

export const createStaffInput = z.object({
  name: z.string().trim().min(2).max(80),
  role: z.enum(["OWNER", "STAFF"]).default("STAFF"),
  permissions: z.array(z.enum(Object.values(Permission) as [string, ...string[]])).default([]),
  ...profileFields,
});

async function assertUsernameFree(tx: Tx, username: string, exceptId?: string) {
  const taken = await tx.staffUser.findFirst({ where: { telegramUsername: username, deletedAt: null, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { id: true } });
  if (taken) throw new DomainError("CONFLICT", "This Telegram username is already in the team", { reason: "username_taken" });
}

const usernameTaken = (error: unknown): never => {
  if (isUniqueViolation(error)) throw new DomainError("CONFLICT", "This Telegram username is already in the team", { reason: "username_taken" });
  throw error;
};

/**
 * Owner creates a staff account (D-048). Without a Telegram username: the login and a generated password are
 * returned ONCE (only the scrypt hash is stored) and the owner passes them on. With a username (D-089): no password
 * yet — the admin bot makes one and sends it in the welcome when the person opens the bot (`welcomeNewStaff`).
 */
export async function createStaffAccount(actor: Actor, raw: z.input<typeof createStaffInput>) {
  const input = parseInput(createStaffInput, raw);
  await authorize(actor, Permission.STAFF_MANAGE, "staff.create");
  const password = input.telegramUsername ? null : generatePassword();
  const passwordHash = password ? await hashPassword(password) : null;
  return withTransaction(async (tx) => {
    if (input.telegramUsername) await assertUsernameFree(tx, input.telegramUsername);
    const base = loginBase(input.name);
    let login = base;
    for (let i = 2; await tx.staffUser.findUnique({ where: { login } }); i++) login = `${base}${i}`;
    const { name, role, permissions, ...profile } = input;
    const staff = await tx.staffUser.create({
      data: { name, role, permissions, login, passwordHash, passwordSetAt: password ? new Date() : null, ...profile },
    });
    // No phone, address or notes in the audit log: the field names are enough.
    await audit(tx, actor, "staff.create", { type: "StaffUser", id: staff.id }, { login, role, permissions, welcome: !!input.telegramUsername });
    return { staffId: staff.id, login, password, welcome: input.telegramUsername ? ("pending" as const) : null, telegramUsername: staff.telegramUsername };
  }).catch(usernameTaken);
}

export const updateStaffInput = z.object({ staffId: z.uuid(), name: z.string().trim().min(2).max(80).optional(), ...profileFields });

/** The owner edits the person's card (D-089); only the fields sent change. */
export async function updateStaffProfile(actor: Actor, raw: z.input<typeof updateStaffInput>) {
  const { staffId, ...input } = parseInput(updateStaffInput, raw);
  await authorize(actor, Permission.STAFF_MANAGE, "staff.update");
  return withTransaction(async (tx) => {
    const current = await tx.staffUser.findUnique({ where: { id: staffId } });
    if (!current || current.deletedAt) throw new DomainError("NOT_FOUND", "Staff member not found");
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
    if (changes.telegramUsername && changes.telegramUsername !== current.telegramUsername) await assertUsernameFree(tx, String(changes.telegramUsername), staffId);
    if (Object.keys(changes).length === 0) return current;
    const updated = await tx.staffUser.update({ where: { id: staffId }, data: changes });
    await audit(tx, actor, "staff.update", { type: "StaffUser", id: staffId }, { fields: Object.keys(changes) });
    return updated;
  }).catch(usernameTaken);
}

/**
 * «Надіслати привітання знову» (D-089): the person lost the welcome before logging in. The old password stops
 * working; a new one comes in the next welcome, when the person writes to the admin bot.
 */
export async function resendStaffWelcome(actor: Actor, raw: { staffId: string }) {
  const { staffId } = parseInput(z.object({ staffId: z.uuid() }), raw);
  await authorize(actor, Permission.STAFF_MANAGE, "staff.resend_welcome");
  const db = getPrisma();
  const current = await db.staffUser.findUnique({ where: { id: staffId } });
  if (!current || current.deletedAt) throw new DomainError("NOT_FOUND", "Staff member not found");
  if (!current.telegramUsername) throw new DomainError("VALIDATION", "Add the Telegram username first", { reason: "no_username" });
  if (current.telegramId !== null) throw new DomainError("CONFLICT", "Already logged in", { reason: "already_linked" });
  await db.staffUser.update({
    where: { id: staffId },
    data: { passwordHash: null, passwordSetAt: null, welcomeSentAt: null, isActive: true, failedLoginAttempts: 0, lockedUntil: null },
  });
  await audit(db, actor, "staff.resend_welcome", { type: "StaffUser", id: staffId });
  return { welcome: "pending" as const };
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The welcome (owner 01.12.2026): name, position, login and password — nothing from the owner's notes. */
export function staffWelcomeText(staff: { name: string; position: string | null; login: string }, password: string): string {
  return [
    `👋 Вітаємо в нашій команді, <b>${escapeHtml(staff.name)}</b>!`,
    staff.position ? `Вас обрано на посаду: <b>${escapeHtml(staff.position)}</b>.` : "Раді, що ви з нами.",
    "",
    "🔐 Ваші дані для входу в цей бот:",
    `Логін: <code>${escapeHtml(staff.login)}</code>`,
    `Пароль: <code>${escapeHtml(password)}</code>`,
    "",
    "Введіть їх нижче: спочатку логін, потім пароль (або в панелі — кнопка «📱 Відкрити панель»). Нікому їх не пересилайте.",
  ].join("\n");
}

type WelcomeTarget = { id: string; name: string; position: string | null; login: string | null };

/**
 * The welcome itself (D-089): a password is made now, only its hash is stored, and the message with the login and
 * password is sent — once (the account must still have no password and no Telegram). If sending fails, nothing
 * changes, so the next try works.
 */
async function deliverWelcome(staff: WelcomeTarget, telegramId: number | bigint, send: (text: string) => Promise<unknown>, now: Date): Promise<boolean> {
  if (!staff.login) return false;
  const db = getPrisma();
  const password = generatePassword();
  const claimed = await db.staffUser.updateMany({
    where: { id: staff.id, passwordHash: null, telegramId: null, deletedAt: null, isActive: true },
    data: { passwordHash: await hashPassword(password), passwordSetAt: now, welcomeSentAt: now, failedLoginAttempts: 0, lockedUntil: null },
  });
  if (claimed.count !== 1) return false; // already sent, or the owner took the password
  try {
    await send(staffWelcomeText({ name: staff.name, position: staff.position, login: staff.login }, password));
  } catch (error) {
    await db.staffUser.updateMany({ where: { id: staff.id, welcomeSentAt: now }, data: { passwordHash: null, passwordSetAt: null, welcomeSentAt: null } });
    throw error;
  }
  await audit(db, SYSTEM_ACTOR, "staff.welcome_sent", { type: "StaffUser", id: staff.id }, { telegramId: String(telegramId) });
  return true;
}

/**
 * A person the owner added with this Telegram username writes to the admin bot (D-089): the welcome goes to this
 * chat now. Telegram does not let a bot write first, so this is the earliest moment for someone who never opened it.
 */
export async function welcomeNewStaff(
  from: { id: number; username?: string | null },
  send: (text: string) => Promise<unknown>,
  now = new Date(),
): Promise<boolean> {
  const username = from.username ? normalizeTelegramUsername(from.username) : null;
  if (!username) return false;
  const staff = await getPrisma().staffUser.findFirst({
    where: { telegramUsername: username, deletedAt: null, isActive: true, telegramId: null, passwordHash: null, login: { not: null } },
  });
  if (!staff) return false;
  return deliverWelcome(staff, from.id, send, now);
}

/** Who wrote to the admin bot without access (D-094): their chat, to send the welcome as soon as the owner adds them. */
export async function rememberAdminBotContact(from: { id: number; username?: string | null }, now = new Date()) {
  const username = from.username ? normalizeTelegramUsername(from.username) : null;
  await getPrisma().adminBotContact.upsert({
    where: { telegramId: BigInt(from.id) },
    create: { telegramId: BigInt(from.id), username, lastSeenAt: now },
    update: { username, lastSeenAt: now },
  });
}

/** A chat seen in the last 30 days: an older one may belong to someone else by now. */
const CONTACT_FRESH_DAYS = 30;

/**
 * Right after «Створити» (or a new username, or «Надіслати привітання знову») (owner 02.12.2026, D-094): if this
 * person has already written to the admin bot, the welcome with the login and password goes to them at once.
 * Otherwise it waits until they open the bot and press «Старт».
 */
export async function welcomeKnownStaff(
  staffId: string,
  send: (chatId: bigint, text: string) => Promise<unknown>,
  now = new Date(),
): Promise<boolean> {
  const db = getPrisma();
  const staff = await db.staffUser.findUnique({ where: { id: staffId } });
  if (!staff?.telegramUsername || staff.passwordHash || staff.telegramId !== null || staff.deletedAt || !staff.isActive || !staff.login) return false;
  const contact = await db.adminBotContact.findFirst({
    where: { username: staff.telegramUsername, lastSeenAt: { gte: new Date(now.getTime() - CONTACT_FRESH_DAYS * 86_400_000) } },
    orderBy: { lastSeenAt: "desc" },
  });
  if (!contact) return false;
  // Someone already in the team under another account is not welcomed again.
  if (await db.staffUser.findUnique({ where: { telegramId: contact.telegramId }, select: { id: true } })) return false;
  return deliverWelcome(staff, contact.telegramId, (text) => send(contact.telegramId, text), now);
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
