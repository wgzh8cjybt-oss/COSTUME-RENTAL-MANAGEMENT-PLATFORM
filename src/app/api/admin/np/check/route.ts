import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { novaPoshtaApiStatus } from "@/server/integrations/nova-poshta/status";
import { checkNovaPoshtaKey } from "@/server/services/nova-poshta";
import { getSettings } from "@/server/services/settings";

export const dynamic = "force-dynamic";

/** «Перевірити ключ» (D-078): who the Nova Poshta key belongs to; stores the sender and its contact person. */
export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const account = await checkNovaPoshtaKey(actor);
  const settings = await getSettings();
  return json({ account, settings, status: novaPoshtaApiStatus(settings.novaPoshta) });
});
