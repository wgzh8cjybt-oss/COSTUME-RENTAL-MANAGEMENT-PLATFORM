import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { countRecipients, createBroadcast, listBroadcasts } from "@/server/services/broadcasts";

export const dynamic = "force-dynamic";

/** History with delivery statistics + current number of recipients per segment (stage 6C). */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const [broadcasts, recipients] = await Promise.all([listBroadcasts(actor), countRecipients(actor)]);
  return json({ broadcasts, recipients });
});

/** Queues a broadcast; the same idempotencyKey twice returns the first one (no double send). */
export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const res = await createBroadcast(actor, await readJson(request));
  return json(res, { status: res.duplicate ? 200 : 201 });
});
