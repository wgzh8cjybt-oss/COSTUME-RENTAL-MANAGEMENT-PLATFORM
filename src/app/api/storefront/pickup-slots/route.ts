import { json, route } from "@/server/http";
import { getPickupSlots } from "@/server/services/storefront";

export const dynamic = "force-dynamic";

export const GET = route(async (request: Request) => {
  return json(await getPickupSlots(new URL(request.url).searchParams.get("date") ?? ""));
});
