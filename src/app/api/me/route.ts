import { authenticateCustomer } from "@/server/auth/customer-session";
import { json, route } from "@/server/http";

export const dynamic = "force-dynamic";

/** Verifies the Telegram session and returns the customer profile. */
export const GET = route(async (request: Request) => {
  const { customer } = await authenticateCustomer(request);
  return json({
    customer: {
      id: customer.id,
      // Questionnaire answers (stage 6C) take precedence over the Telegram profile names.
      firstName: customer.profileFirstName ?? customer.firstName,
      lastName: customer.profileLastName ?? customer.lastName,
      phone: customer.phone,
      marketingConsent: customer.marketingConsent,
      locale: customer.locale,
    },
  });
});
