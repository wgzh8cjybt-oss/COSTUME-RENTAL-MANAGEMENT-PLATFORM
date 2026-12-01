import { json, route } from "@/server/http";
import { listStorefrontCollections } from "@/server/services/collections";

export const dynamic = "force-dynamic";

/** «Підбірки» above the client catalog (D-073): the owner's own, recommended, new and popular costumes. */
export const GET = route(async () => json({ collections: await listStorefrontCollections() }));
