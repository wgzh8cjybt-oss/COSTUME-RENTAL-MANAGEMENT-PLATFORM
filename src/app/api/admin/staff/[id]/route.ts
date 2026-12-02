import { z } from "zod";
import { sendWelcomeIfKnown } from "@/bots/admin/welcome";
import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { deactivateStaff, deleteStaff, resendStaffWelcome, resetStaffPassword, updateStaffProfile, type updateStaffInput } from "@/server/services/staff";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

const body = z.object({ action: z.enum(["reset", "deactivate", "delete", "welcome"]) });

/**
 * reset → new password (shown once, Telegram unbound); deactivate → access ends now;
 * delete → removed from the team for good, owner only (D-068; history is kept);
 * welcome → a new welcome with a new password when the person next writes to the admin bot (D-089).
 */
export const POST = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const staffId = (await ctx.params).id;
  const { action } = parseInput(body, await readJson(request));
  if (action === "reset") return json(await resetStaffPassword(actor, { staffId }));
  if (action === "delete") return json(await deleteStaff(actor, { staffId }));
  if (action === "welcome") {
    const res = await resendStaffWelcome(actor, { staffId });
    return json({ ...res, welcomeSent: await sendWelcomeIfKnown(staffId) });
  }
  await deactivateStaff(actor, { staffId });
  return json({ ok: true });
});

/** The person's card (D-089): name, Telegram username, position and the owner's own notes. */
export const PATCH = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const staffId = (await ctx.params).id;
  const raw = (await readJson(request)) as Omit<z.input<typeof updateStaffInput>, "staffId">;
  await updateStaffProfile(actor, { ...raw, staffId });
  // A new username of someone still waiting for the welcome: send it now if they already wrote to the bot (D-094).
  const welcomeSent = raw.telegramUsername ? await sendWelcomeIfKnown(staffId) : false;
  return json({ ok: true, welcomeSent });
});
