import { json, route } from "@/server/http";
import { listProducts } from "@/server/services/storefront";

export const dynamic = "force-dynamic";

export const GET = route(async (request: Request) => {
  const params = Object.fromEntries(new URL(request.url).searchParams);
  return json({ products: await listProducts(params) });
});
