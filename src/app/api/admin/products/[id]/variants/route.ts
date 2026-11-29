import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { addVariant } from "@/server/services/catalog";

export const dynamic = "force-dynamic";

export const POST = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const body = (await readJson(request)) as Record<string, unknown>;
  const variant = await addVariant(actor, { ...(body as { sizeLabel: string }), productId: (await ctx.params).id });
  return json({ variant }, { status: 201 });
});
