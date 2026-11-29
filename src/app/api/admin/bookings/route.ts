import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { BOOKING_GROUPS, listBookingsByGroup, searchBookings, type BookingGroup } from "@/server/services/admin-queries";

export const dynamic = "force-dynamic";

/** GET ?group=new|toShip|active|returns|overdue|inspection  or  ?q=search */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const sp = new URL(request.url).searchParams;
  const q = sp.get("q")?.trim();
  if (q) return json({ bookings: await searchBookings(actor, q, 30) });
  const group = (sp.get("group") ?? "new") as BookingGroup;
  if (!(group in BOOKING_GROUPS)) return json({ bookings: [] });
  return json({ bookings: await listBookingsByGroup(actor, group, 50) });
});
