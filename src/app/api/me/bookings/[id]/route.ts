import { authenticateCustomer } from "@/server/auth/customer-session";
import { json, route } from "@/server/http";
import { getMyBooking } from "@/server/services/storefront";

export const dynamic = "force-dynamic";

export const GET = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { customer } = await authenticateCustomer(request);
  const { id } = await ctx.params;
  return json({ booking: await getMyBooking(customer.id, id) });
});
