import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { authorize, Permission } from "@/server/auth/permissions";
import { json, readJson, route } from "@/server/http";
import { cardPaymentsAvailable } from "@/server/services/payments";
import { novaPoshtaApiStatus } from "@/server/integrations/nova-poshta/status";
import { getSettings, updateSettings, type SettingsPatch } from "@/server/services/settings";

export const dynamic = "force-dynamic";

/** Business settings for the owner (same validation as the admin bot). */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  await authorize(actor, Permission.SETTINGS_MANAGE, "settings.view");
  // Which integrations are connected (set in Railway Variables, never shown): D-064.
  const settings = await getSettings();
  return json({ settings, integrations: { cardPayments: cardPaymentsAvailable(), novaPoshta: novaPoshtaApiStatus(settings.novaPoshta) } });
});

export const PATCH = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const settings = await updateSettings(actor, (await readJson(request)) as SettingsPatch);
  return json({ settings, integrations: { cardPayments: cardPaymentsAvailable(), novaPoshta: novaPoshtaApiStatus(settings.novaPoshta) } });
});
