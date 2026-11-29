import { z } from "zod";
import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { authorize, Permission } from "@/server/auth/permissions";
import { json, readJson, route } from "@/server/http";
import { createUnit } from "@/server/services/inventory";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

const body = z.object({
  variantId: z.uuid(),
  count: z.int().min(1).max(50),
  /** Latin letters, e.g. DIN → DIN-001, DIN-002 … (D-023). */
  prefix: z.string().trim().regex(/^[A-Za-z]{2,10}$/),
  /** Inflatables: blower and battery checked at intake (otherwise not bookable, D-025). */
  techOk: z.boolean().default(false),
  purchaseCost: z.int().min(0).optional(),
});

/** Adds N physical units with automatic inventory numbers (owner only). */
export const POST = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  await authorize(actor, Permission.CATALOG_MANAGE, "admin.units_add");
  const input = parseInput(body, await readJson(request));
  const productId = (await ctx.params).id;
  const created: string[] = [];
  for (let i = 0; i < input.count; i++) {
    const unit = await createUnit(actor, {
      productId, variantId: input.variantId, inventoryPrefix: input.prefix,
      techStatus: input.techOk ? "OK" : undefined, purchaseCost: input.purchaseCost,
    });
    created.push(unit.inventoryNumber);
  }
  return json({ created }, { status: 201 });
});
