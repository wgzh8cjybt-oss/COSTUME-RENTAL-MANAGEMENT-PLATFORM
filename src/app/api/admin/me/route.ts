import { hasPermission, Permission } from "@/server/auth/permissions";
import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

/** Who is using the panel and which sections they may open (D-057). */
export const GET = route(async (request: Request) => {
  const { actor, staff } = await authenticateStaffRequest(request);
  return json({
    staff: { name: staff.name, role: staff.role, login: staff.login, permissions: staff.permissions, position: staff.position },
    ownerBootstrap: staff.telegramId?.toString() === process.env.OWNER_TELEGRAM_ID,
    can: {
      bookings: hasPermission(actor, Permission.BOOKINGS_MANAGE),
      catalog: hasPermission(actor, Permission.CATALOG_MANAGE),
      finance: hasPermission(actor, Permission.FINANCE),
      settings: hasPermission(actor, Permission.SETTINGS_MANAGE),
      staff: hasPermission(actor, Permission.STAFF_MANAGE),
      customers: hasPermission(actor, Permission.CUSTOMERS_VIEW),
      broadcasts: hasPermission(actor, Permission.BROADCAST),
    },
  });
});
