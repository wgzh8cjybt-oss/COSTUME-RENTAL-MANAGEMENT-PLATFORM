import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { setNovaPoshtaSenderPoint, type senderPointInput } from "@/server/services/nova-poshta";
import { getSettings } from "@/server/services/settings";
import type { z } from "zod";

export const dynamic = "force-dynamic";

/** The sender city and branch chosen from the Nova Poshta list (D-078). */
export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const res = await setNovaPoshtaSenderPoint(actor, (await readJson(request)) as z.input<typeof senderPointInput>);
  return json({ ...res, settings: await getSettings() });
});
