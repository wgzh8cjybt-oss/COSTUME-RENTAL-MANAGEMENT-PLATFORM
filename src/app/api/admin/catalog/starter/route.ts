import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { importStarterCatalog, listStarterCatalog, type importStarterInput } from "@/server/services/starter-catalog";
import type { z } from "zod";

export const dynamic = "force-dynamic";

/** The owner's 12 costumes from the chat photos (D-071): which are already in the catalog. */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  return json(await listStarterCatalog(actor));
});

/** Adds the chosen ones as drafts with their photos; repeated requests add nothing twice. */
export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const res = await importStarterCatalog(actor, (await readJson(request)) as z.input<typeof importStarterInput>);
  return json(res, { status: res.created.length ? 201 : 200 });
});
