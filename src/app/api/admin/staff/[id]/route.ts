import { z } from "zod";
import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { deactivateStaff, deleteStaff, resetStaffPassword } from "@/server/services/staff";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

const body = z.object({ action: z.enum(["reset", "deactivate", "delete"]) });

/**
 * reset → new password (shown once, Telegram unbound); deactivate → access ends now;
 * delete → removed from the team for good, owner only (D-068; history is kept).
 */
export const POST = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const staffId = (await ctx.params).id;
  const { action } = parseInput(body, await readJson(request));
  if (action === "reset") return json(await resetStaffPassword(actor, { staffId }));
  if (action === "delete") return json(await deleteStaff(actor, { staffId }));
  await deactivateStaff(actor, { staffId });
  return json({ ok: true });
});
