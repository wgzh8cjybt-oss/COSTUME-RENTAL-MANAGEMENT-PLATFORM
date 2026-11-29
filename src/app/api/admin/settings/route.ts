import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { authorize, Permission } from "@/server/auth/permissions";
import { json, readJson, route } from "@/server/http";
import { getSettings, updateSettings, type SettingsPatch } from "@/server/services/settings";

export const dynamic = "force-dynamic";

/** Business settings for the owner (same validation as the admin bot). */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  await authorize(actor, Permission.SETTINGS_MANAGE, "settings.view");
  return json({ settings: await getSettings() });
});

export const PATCH = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const settings = await updateSettings(actor, (await readJson(request)) as SettingsPatch);
  return json({ settings });
});
