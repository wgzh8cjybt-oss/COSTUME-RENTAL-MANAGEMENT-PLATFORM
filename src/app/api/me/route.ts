import { authenticateCustomer } from "@/server/auth/customer-session";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

/** Verifies the Telegram session and returns the customer profile. */
export const GET = route(async (request: Request) => {
  const { customer } = await authenticateCustomer(request);
  return json({
    customer: { id: customer.id, firstName: customer.firstName, lastName: customer.lastName, phone: customer.phone, locale: customer.locale },
  });
});
