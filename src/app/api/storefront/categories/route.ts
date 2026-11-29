import { json, route } from "@/server/http";
import { listCategories } from "@/server/services/storefront";

export const dynamic = "force-dynamic";

export const GET = route(async () => json({ categories: await listCategories() }));
