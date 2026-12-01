import { z } from "zod";
import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { createCollection, listCollectionsAdmin, reorderCollections } from "@/server/services/collections";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

/** The owner's «Підбірки» and the costumes to put in them (D-073). */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  return json(await listCollectionsAdmin(actor));
});

const body = z.union([
  z.object({ action: z.literal("order"), ids: z.array(z.string()) }),
  z.object({ name: z.string(), emoji: z.string().nullable().optional() }),
]);

/** {name, emoji} → a new collection; {action: "order", ids} → their order on the catalog page. */
export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const input = parseInput(body, await readJson(request));
  if ("action" in input) return json(await reorderCollections(actor, { ids: input.ids }));
  return json({ collection: await createCollection(actor, input) }, { status: 201 });
});
