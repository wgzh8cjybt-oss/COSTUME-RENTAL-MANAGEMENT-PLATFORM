import { authenticateCustomer } from "@/server/auth/customer-session";
import { json, route } from "@/server/http";
import { startCardPayment } from "@/server/services/payments";

export const dynamic = "force-dynamic";

/** The customer pays what is due now by card (monobank invoice, D-064): returns the payment page. */
export const POST = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateCustomer(request);
  const { id } = await ctx.params;
  return json(await startCardPayment(actor, { bookingId: id }));
});
