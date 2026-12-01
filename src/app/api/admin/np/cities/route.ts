import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { findNovaPoshtaCities } from "@/server/services/nova-poshta";

export const dynamic = "force-dynamic";

/** Cities of the Nova Poshta directory (D-078): `?q=Київ`. */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const q = new URL(request.url).searchParams.get("q") ?? "";
  return json({ cities: await findNovaPoshtaCities(actor, { query: q }) });
});
