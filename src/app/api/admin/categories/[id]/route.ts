import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { updateCategory } from "@/server/services/catalog";

export const dynamic = "force-dynamic";

/** Owner edits a category: name, publication, «Чим більше — тим вигідніше» table (D-060). */
export const PATCH = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const body = (await readJson(request)) as Record<string, unknown>;
  const category = await updateCategory(actor, { ...body, categoryId: (await ctx.params).id } as Parameters<typeof updateCategory>[1]);
  return json({ category });
});
