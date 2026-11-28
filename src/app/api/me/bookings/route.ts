import { authenticateCustomer } from "@/server/auth/customer-session";
import { json, readJson, route } from "@/server/http";
import { rateLimit } from "@/server/rate-limit";
import { createBooking, type CreateBookingInput } from "@/server/services/booking";
import { listMyBookings } from "@/server/services/storefront";

export const dynamic = "force-dynamic";

export const GET = route(async (request: Request) => {
  const { customer } = await authenticateCustomer(request);
  return json({ bookings: await listMyBookings(customer.id) });
});

/** Creates a booking for the Telegram-verified customer. Identity never comes from the body. */
export const POST = route(async (request: Request) => {
  const { actor, customer } = await authenticateCustomer(request);
  rateLimit(`booking:${customer.id}`, 10, 60_000);
  const body = (await readJson(request)) as Record<string, unknown>;
  const { customerId: _ignored, source: _source, ...rest } = body;
  void _ignored;
  void _source;
  const result = await createBooking(actor, { ...(rest as CreateBookingInput), source: "MINI_APP" });
  return json(result, { status: result.replayed ? 200 : 201 });
});
