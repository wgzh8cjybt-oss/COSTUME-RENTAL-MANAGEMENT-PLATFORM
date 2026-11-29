import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { json, readJson, route } from "@/server/http";
import { createProduct, type createProductInput } from "@/server/services/catalog";
import { listProductsForAdmin } from "@/server/services/catalog-admin";
import type { z } from "zod";

export const dynamic = "force-dynamic";

export const GET = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  return json({ products: await listProductsForAdmin(actor) });
});

/** Create a costume (owner only — checked by the service). */
export const POST = route(async (request: Request) => {
  const { actor } = await authenticateStaffRequest(request);
  const product = await createProduct(actor, (await readJson(request)) as z.input<typeof createProductInput>);
  return json({ product }, { status: 201 });
});
