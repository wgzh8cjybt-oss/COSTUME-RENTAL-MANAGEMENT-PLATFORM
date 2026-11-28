import { json, route } from "@/server/http";
import { getProductBySlug } from "@/server/services/storefront";

export const dynamic = "force-dynamic";

export const GET = route(async (_request: Request, ctx: { params: Promise<{ slug: string }> }) => {
  const { slug } = await ctx.params;
  return json({ product: await getProductBySlug(slug) });
});
