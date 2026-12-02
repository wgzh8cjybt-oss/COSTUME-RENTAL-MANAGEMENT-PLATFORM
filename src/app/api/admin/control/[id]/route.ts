import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { reviewHandoverProblem } from "@/server/services/handover-control";

export const dynamic = "force-dynamic";

/** «Переглянуто» (D-092): the owner has seen this failed check; it stays in the history. */
export const POST = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  return json(await reviewHandoverProblem(actor, { checkId: (await ctx.params).id }));
});
