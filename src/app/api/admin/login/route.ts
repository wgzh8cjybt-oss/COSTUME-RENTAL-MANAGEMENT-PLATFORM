import { z } from "zod";
import { readInitData } from "@/server/auth/customer-session";
import { verifyInitData } from "@/server/auth/telegram-init-data";
import { DomainError } from "@/server/errors";
import { json, readJson, route } from "@/server/http";
import { clientIp, rateLimit } from "@/server/rate-limit";
import { loginStaff } from "@/server/services/staff";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

const body = z.object({ login: z.string().trim().min(2).max(60), password: z.string().min(4).max(100) });

/**
 * Panel login with the login + password issued by the owner (D-048): binds this Telegram
 * account (verified by the admin bot signature) to the staff account.
 */
export const POST = route(async (request: Request) => {
  const token = process.env.TELEGRAM_ADMIN_BOT_TOKEN;
  if (!token) throw new DomainError("NOT_CONFIGURED", "Admin bot is not configured yet");
  const raw = readInitData(request);
  if (!raw) throw new DomainError("UNAUTHENTICATED", "Open the panel from the admin bot");
  const { user } = verifyInitData(raw, token);
  rateLimit(`panel-login:${user.id}:${clientIp(request)}`, 10, 15 * 60_000);
  const input = parseInput(body, await readJson(request));
  await loginStaff(BigInt(user.id), input.login, input.password);
  return json({ ok: true });
});
