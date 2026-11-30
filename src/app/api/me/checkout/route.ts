import { authenticateCustomer } from "@/server/auth/customer-session";
import { json, readJson, route } from "@/server/http";
import { rateLimit } from "@/server/rate-limit";
import { withTransaction } from "@/server/db/tx";
import { checkout, type CheckoutInput } from "@/server/services/booking";
import { saveCheckoutProfile } from "@/server/services/customers";

export const dynamic = "force-dynamic";

/**
 * The cart's main button (D-066): rentals «Забронювати», purchases «Купити», or both at once — one
 * request, both orders or neither. Identity comes from Telegram initData, never from the body.
 */
export const POST = route(async (request: Request) => {
  const { actor, customer } = await authenticateCustomer(request);
  rateLimit(`booking:${customer.id}`, 10, 60_000);
  const body = (await readJson(request)) as Record<string, unknown>;
  const { customerId: _ignored, source: _source, contactFirstName, contactLastName, marketingConsent, ...rest } = body;
  void _ignored;
  void _source;
  const result = await checkout(actor, { ...(rest as CheckoutInput), source: "MINI_APP" });
  if (!result.replayed) {
    // Name, surname and the optional consent are collected only here, at checkout (D-058).
    // A failure here must not affect the orders, which are already confirmed.
    await withTransaction((tx) =>
      saveCheckoutProfile(tx, customer.id, { firstName: contactFirstName, lastName: contactLastName, marketingConsent }),
    ).catch((error) => console.error("checkout profile not saved", error instanceof Error ? error.message : error));
  }
  return json(result, { status: result.replayed ? 200 : 201 });
});
