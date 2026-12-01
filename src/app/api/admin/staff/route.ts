import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { canDeleteStaff, createStaffAccount, listStaff, type createStaffInput } from "@/server/services/staff";
import type { z } from "zod";

export const dynamic = "force-dynamic";

/** Team list (owner). Password hashes never leave the server. */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const staff = await listStaff(actor);
  return json({
    staff: staff.map((s) => ({
      id: s.id, name: s.name, role: s.role, permissions: s.permissions, login: s.login, isActive: s.isActive,
      linked: s.telegramId !== null, lastLoginAt: s.lastLoginAt, isSelf: actor.type === "STAFF" && actor.staffId === s.id,
      canDelete: canDeleteStaff(actor, s),
    })),
  });
});

/** Creates an account; the generated password is returned ONCE. */
export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const res = await createStaffAccount(actor, (await readJson(request)) as z.input<typeof createStaffInput>);
  return json(res, { status: 201 });
});
