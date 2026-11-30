import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { getCustomerCard } from "@/server/services/customers";

export const dynamic = "force-dynamic";

/** Customer card: contacts, consent history, groups, bookings (amounts only with finance). */
export const GET = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  return json(await getCustomerCard(actor, (await ctx.params).id));
});
