import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { updateCollection } from "@/server/services/collections";

export const dynamic = "force-dynamic";

/** Rename, hide / show, or set the costumes of a collection (the full list, in order). */
export const PATCH = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const patch = (await readJson(request)) as Record<string, unknown>;
  return json(await updateCollection(actor, { ...patch, collectionId: (await ctx.params).id }));
});
