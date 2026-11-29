import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { createCategory, type createCategoryInput } from "@/server/services/catalog";
import { listCategoriesForAdmin } from "@/server/services/catalog-admin";
import type { z } from "zod";

export const dynamic = "force-dynamic";

export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  return json({ categories: await listCategoriesForAdmin(actor) });
});

export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const category = await createCategory(actor, (await readJson(request)) as z.input<typeof createCategoryInput>);
  return json({ category }, { status: 201 });
});
