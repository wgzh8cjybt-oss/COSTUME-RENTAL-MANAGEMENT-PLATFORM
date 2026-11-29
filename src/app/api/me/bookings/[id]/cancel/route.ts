import { z } from "zod";
import { authenticateCustomer } from "@/server/auth/customer-session";
import { json, readJson, route } from "@/server/http";
import { cancelBooking } from "@/server/services/booking";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

export const POST = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateCustomer(request);
  const { id } = await ctx.params;
  const { reason } = parseInput(z.object({ reason: z.string().trim().min(2).max(500) }), await readJson(request));
  return json(await cancelBooking(actor, { bookingId: id, reason }));
});
