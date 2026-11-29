import { json, route } from "@/server/http";
import { availabilityCalendar } from "@/server/services/storefront";

export const dynamic = "force-dynamic";

/** GET ?variants=id1,id2&from=YYYY-MM-DD&to=YYYY-MM-DD */
export const GET = route(async (request: Request) => {
  const sp = new URL(request.url).searchParams;
  const variants = (sp.get("variants") ?? "").split(",").filter(Boolean);
  return json(await availabilityCalendar(variants, { from: sp.get("from") ?? "", to: sp.get("to") ?? "" }));
});
