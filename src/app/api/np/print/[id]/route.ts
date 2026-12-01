import { errorResponse } from "@/server/http";
import { npPrintBySignedLink } from "@/server/services/nova-poshta";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * The printed waybill (PDF) by a signed, 10-minute link from the panel (D-078): the Mini App opens it in the
 * browser, where no login header exists. The Nova Poshta key stays on the server.
 */
export async function GET(request: Request, ctx: Ctx) {
  const url = new URL(request.url);
  try {
    const res = await npPrintBySignedLink((await ctx.params).id, Number(url.searchParams.get("exp")), url.searchParams.get("sig") ?? "");
    if (!res) return new Response("Посилання недійсне або застаріло — відкрийте друк ще раз з панелі.", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
    return new Response(new Uint8Array(res.pdf), {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": `inline; filename="TTN-${res.number}.pdf"`,
        "cache-control": "private, no-store",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
