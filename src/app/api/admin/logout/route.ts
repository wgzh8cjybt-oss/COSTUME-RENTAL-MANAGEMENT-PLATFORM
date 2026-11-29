import { getPrisma } from "@/server/db/client";
import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

/** Unbinds this Telegram account; the next visit asks for login + password again. */
export const POST = route(async (request: Request) => {
  const { staff } = await authenticateStaffRequest(request);
  if (staff.role === "OWNER" && staff.telegramId?.toString() === process.env.OWNER_TELEGRAM_ID) {
    // The owner from OWNER_TELEGRAM_ID is re-created on every request: logging out makes no sense.
    return json({ ok: false, reason: "owner_bootstrap" });
  }
  await getPrisma().staffUser.update({ where: { id: staff.id }, data: { telegramId: null } });
  await getPrisma().auditLog.create({ data: { actorType: "STAFF", actorId: staff.id, action: "auth.staff_logout" } });
  return json({ ok: true });
});
