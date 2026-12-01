import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { authorize, Permission } from "@/server/auth/permissions";
import { json, readJson, route } from "@/server/http";
import { getTexts, PUBLIC_TEXT_KEYS, setPublicText } from "@/server/services/texts";

export const dynamic = "force-dynamic";

/** The terms customers see in «Умови» (D-081), for the owner to read and edit. */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  await authorize(actor, Permission.SETTINGS_MANAGE, "text.view");
  return json({ texts: await getTexts(PUBLIC_TEXT_KEYS, "uk") });
});

/** `{ key: "terms.rental", value: "…" }`. */
export const PUT = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const body = (await readJson(request)) as { key?: unknown; value?: unknown };
  await setPublicText(actor, { key: String(body.key ?? ""), value: typeof body.value === "string" ? body.value : "" });
  return json({ texts: await getTexts(PUBLIC_TEXT_KEYS, "uk") });
});
