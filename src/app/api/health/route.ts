import { getPrisma } from "@/server/db/client";

export const dynamic = "force-dynamic";

/** Liveness + database connectivity check for the reverse proxy / monitoring. */
export async function GET() {
  try {
    await getPrisma().$queryRaw`SELECT 1`;
    return Response.json({ ok: true, db: "up" });
  } catch {
    return Response.json({ ok: false, db: "down" }, { status: 503 });
  }
}
