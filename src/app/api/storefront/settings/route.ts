import { json, route } from "@/server/http";
import { getPublicSettings } from "@/server/services/storefront";

export const dynamic = "force-dynamic";

export const GET = route(async (request: Request) => {
  const locale = new URL(request.url).searchParams.get("locale") === "ru" ? "ru" : "uk";
  return json({ settings: await getPublicSettings(locale) });
});
