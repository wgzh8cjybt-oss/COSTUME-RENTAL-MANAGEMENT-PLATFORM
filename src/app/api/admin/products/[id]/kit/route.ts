import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { setKitComponents } from "@/server/services/catalog-admin";

export const dynamic = "force-dynamic";

export const PUT = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const body = (await readJson(request)) as { items?: unknown };
  await setKitComponents(actor, { productId: (await ctx.params).id, items: body.items as never });
  return json({ ok: true });
});
