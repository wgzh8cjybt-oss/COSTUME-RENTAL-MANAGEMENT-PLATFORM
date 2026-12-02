import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { listHandoverProblems } from "@/server/services/handover-control";

export const dynamic = "force-dynamic";

/** The owner's list of failed hand-over / shipment checks (D-092): not reviewed first. */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  return json({ problems: await listHandoverProblems(actor) });
});
