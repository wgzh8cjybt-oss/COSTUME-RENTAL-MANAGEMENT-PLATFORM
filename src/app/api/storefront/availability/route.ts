import { json, readJson, route } from "@/server/http";
import { clientIp, rateLimit } from "@/server/rate-limit";
import { checkAvailability } from "@/server/services/booking";
import { parseInput } from "@/server/validation";
import { z } from "zod";

export const dynamic = "force-dynamic";

const body = z.object({
  items: z.array(z.object({ variantId: z.string(), quantity: z.number() })),
  deliveryMethod: z.enum(["PICKUP", "NOVA_POSHTA"]),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  pickupAt: z.string().optional(),
  returnAt: z.string().optional(),
});

/** Exact availability + price estimate for a cart and period (final check happens on booking). */
export const POST = route(async (request: Request) => {
  rateLimit(`availability:${clientIp(request)}`, 60, 60_000);
  const input = parseInput(body, await readJson(request));
  return json(await checkAvailability(input));
});
