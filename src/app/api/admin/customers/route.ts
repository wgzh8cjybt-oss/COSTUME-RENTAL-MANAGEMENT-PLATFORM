import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { listCustomers } from "@/server/services/customers";

export const dynamic = "force-dynamic";

/** Customer base for the owner (stage 6C): ?q= search, ?filter=all|subscribed|group|bookings, ?page= */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const params = new URL(request.url).searchParams;
  return json(await listCustomers(actor, {
    q: params.get("q") ?? undefined,
    filter: params.get("filter") ?? undefined,
    page: params.get("page") ?? undefined,
  }));
});
