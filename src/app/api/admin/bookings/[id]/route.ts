import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { getPanelBooking, performPanelAction, type PanelAction } from "@/server/services/admin-panel";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Booking card with the actions this person may perform; money balances only with finance. */
export const GET = route(async (request: Request, ctx: Ctx) => {
  const { actor } = await authenticateStaffRequest(request);
  return json(await getPanelBooking(actor, (await ctx.params).id));
});

/** Performs one action (status, cancel, money, waybill, pickup address, inspection) and returns the fresh card. */
export const POST = route(async (request: Request, ctx: Ctx) => {
  const { actor } = await authenticateStaffRequest(request);
  const id = (await ctx.params).id;
  const result = await performPanelAction(actor, id, (await readJson(request)) as PanelAction);
  return json({ ...(await getPanelBooking(actor, id)), result });
});
