import type { StaffUser } from "@/generated/prisma/client";
import { getPrisma } from "@/server/db/client";
import { DomainError } from "@/server/errors";
import { bootstrapOwner } from "@/server/services/staff";
import type { Actor } from "./actor";
import { readInitData } from "./customer-session";
import { verifyInitData } from "./telegram-init-data";

/**
 * Owner/staff Mini App (stage 6B): opened from the ADMIN bot, so initData is verified with the
 * admin bot token; the Telegram user must be an active staff member (same allowlist as the bot).
 * Permissions decide what each person sees (D-057).
 */
export async function authenticateStaffRequest(request: Request): Promise<{ actor: Actor; staff: StaffUser }> {
  const token = process.env.TELEGRAM_ADMIN_BOT_TOKEN;
  if (!token) throw new DomainError("NOT_CONFIGURED", "Admin bot is not configured yet");
  const raw = readInitData(request);
  if (!raw) throw new DomainError("UNAUTHENTICATED", "Open the panel from the admin bot");
  const data = verifyInitData(raw, token);
  await bootstrapOwner(process.env.OWNER_TELEGRAM_ID, "Власник");
  const db = getPrisma();
  const staff = await db.staffUser.findUnique({ where: { telegramId: BigInt(data.user.id) } });
  if (!staff || !staff.isActive) {
    await db.auditLog.create({
      data: { actorType: "SYSTEM", action: "auth.staff_denied", success: false, data: { telegramId: String(data.user.id), context: "owner_mini_app" } },
    });
    throw new DomainError("FORBIDDEN", "Not an authorized staff member");
  }
  return { actor: { type: "STAFF", staffId: staff.id, role: staff.role, permissions: staff.permissions }, staff };
}
