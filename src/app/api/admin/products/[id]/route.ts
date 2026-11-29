import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { updateProduct } from "@/server/services/catalog";
import { getProductForAdmin } from "@/server/services/catalog-admin";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route(async (request: Request, ctx: Ctx) => {
  const { actor } = await authenticateStaffRequest(request);
  return json({ product: await getProductForAdmin(actor, (await ctx.params).id) });
});

/** Partial update incl. publication status; existing bookings keep their prices. */
export const PATCH = route(async (request: Request, ctx: Ctx) => {
  const { actor } = await authenticateStaffRequest(request);
  const patch = (await readJson(request)) as Record<string, unknown>;
  const product = await updateProduct(actor, { productId: (await ctx.params).id, patch });
  return json({ product });
});
