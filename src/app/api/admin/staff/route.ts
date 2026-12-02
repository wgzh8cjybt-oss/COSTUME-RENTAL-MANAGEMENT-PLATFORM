import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { sendWelcomeIfKnown } from "@/bots/admin/welcome";
import { adminBotApi } from "@/server/integrations/telegram/bot-api";
import { json, readJson, route } from "@/server/http";
import { canDeleteStaff, createStaffAccount, listStaff, type createStaffInput } from "@/server/services/staff";
import type { z } from "zod";

export const dynamic = "force-dynamic";

/** The admin bot link a new person opens to get the welcome (D-089); null while the bot is not set up. */
async function adminBotLink(): Promise<string | null> {
  try {
    const username = await adminBotApi()?.getUsername();
    return username ? `https://t.me/${username}?start=team` : null;
  } catch {
    return null;
  }
}

/**
 * Team list (owner). Password hashes never leave the server. The phone, the addresses and the notes are the
 * owner's own (D-089): only people who manage the team see this list.
 */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const staff = await listStaff(actor);
  return json({
    staff: staff.map((s) => ({
      id: s.id, name: s.name, role: s.role, permissions: s.permissions, login: s.login, isActive: s.isActive,
      linked: s.telegramId !== null, lastLoginAt: s.lastLoginAt, isSelf: actor.type === "STAFF" && actor.staffId === s.id,
      canDelete: canDeleteStaff(actor, s),
      telegramUsername: s.telegramUsername, position: s.position, phone: s.phone, homeAddress: s.homeAddress,
      registrationAddress: s.registrationAddress, notes: s.notes, welcomeSentAt: s.welcomeSentAt,
      /** The welcome with the login and password waits for the person to write to the admin bot. */
      welcomePending: s.telegramUsername !== null && s.passwordHash === null && s.telegramId === null && s.isActive,
    })),
    botLink: await adminBotLink(),
  });
});

/** Creates an account; without a Telegram username the generated password is returned ONCE. */
export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const res = await createStaffAccount(actor, (await readJson(request)) as z.input<typeof createStaffInput>);
  // Already wrote to the admin bot → the welcome with the login and password goes now (D-094).
  const welcomeSent = res.welcome === "pending" ? await sendWelcomeIfKnown(res.staffId) : false;
  return json({ ...res, welcomeSent, botLink: await adminBotLink() }, { status: 201 });
});
