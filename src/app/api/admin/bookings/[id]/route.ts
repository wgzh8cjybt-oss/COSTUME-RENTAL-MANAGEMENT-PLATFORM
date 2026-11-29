import { z } from "zod";
import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { DomainError } from "@/server/errors";
import { json, route } from "@/server/http";
import { getAdminBooking } from "@/server/services/admin-queries";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

/** Booking card for staff; money balances only with the finance permission. */
export const GET = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const id = parseInput(z.uuid(), (await ctx.params).id);
  const data = await getAdminBooking(actor, id);
  if (!data) throw new DomainError("NOT_FOUND", "Booking not found");
  const { booking, balances, canSeeFinance } = data;
  return json({ booking, balances: canSeeFinance ? balances : null });
});
