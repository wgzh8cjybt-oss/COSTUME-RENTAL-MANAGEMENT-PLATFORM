import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { findNovaPoshtaWarehouses } from "@/server/services/nova-poshta";

export const dynamic = "force-dynamic";

/** Branches and parcel lockers of a city (D-078): `?cityRef=…&q=12`. */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const params = new URL(request.url).searchParams;
  return json({ warehouses: await findNovaPoshtaWarehouses(actor, { cityRef: params.get("cityRef") ?? "", query: params.get("q") ?? "" }) });
});
