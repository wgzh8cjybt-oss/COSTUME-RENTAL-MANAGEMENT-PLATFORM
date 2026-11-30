import { z } from "zod";
import { json, readJson, route } from "@/server/http";
import { clientIp, rateLimit } from "@/server/rate-limit";
import { checkPurchase } from "@/server/services/booking";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

const body = z.object({ items: z.array(z.object({ variantId: z.string(), quantity: z.number() })) });

/** Can these costumes be bought now, and for how much (D-066). The final check happens on ordering. */
export const POST = route(async (request: Request) => {
  rateLimit(`purchase:${clientIp(request)}`, 60, 60_000);
  const input = parseInput(body, await readJson(request));
  return json(await checkPurchase(input));
});
