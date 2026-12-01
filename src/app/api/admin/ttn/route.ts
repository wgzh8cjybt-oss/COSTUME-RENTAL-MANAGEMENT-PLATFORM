import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, route } from "@/server/http";
import { listTtnCards } from "@/server/services/admin-panel";

export const dynamic = "force-dynamic";

/** «📦 ТТН» on the orders tab (D-074): Nova Poshta orders still to be sent, each with its TTN card state. */
export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  return json({ cards: await listTtnCards(actor) });
});
