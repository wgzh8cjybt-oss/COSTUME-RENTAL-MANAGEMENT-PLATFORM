import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as media from "@/app/api/media/[...key]/route";
import { S3Storage, setStorageOverride, type ObjectStorage, type StoredObject } from "@/server/integrations/storage";
import { mediaUrl } from "@/server/services/storefront";

/** Photo storage in a private Railway bucket, served by the app (D-059). */
class MemoryStorage implements ObjectStorage {
  objects = new Map<string, StoredObject>();
  async put(key: string, body: Uint8Array, contentType: string) {
    this.objects.set(key, { body, contentType, size: body.byteLength });
  }
  async get(key: string) {
    return this.objects.get(key) ?? null;
  }
}

const ENV = ["APP_BASE_URL", "MEDIA_PUBLIC_BASE_URL"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setStorageOverride(undefined);
  vi.restoreAllMocks();
});

const ctx = (key: string) => ({ params: Promise.resolve({ key: key.split("/") }) });

describe("photo delivery from a private bucket (D-059)", () => {
  it("photo URLs: public CDN if configured, otherwise the app's /api/media; none without storage", () => {
    process.env.APP_BASE_URL = "https://app.example.test/";
    delete process.env.MEDIA_PUBLIC_BASE_URL;
    setStorageOverride(null);
    expect(mediaUrl("products/a/b.jpg")).toBeNull();
    setStorageOverride(new MemoryStorage());
    expect(mediaUrl("products/a/b c.jpg")).toBe("https://app.example.test/api/media/products/a/b%20c.jpg");
    process.env.MEDIA_PUBLIC_BASE_URL = "https://cdn.example.test";
    expect(mediaUrl("products/a/b.jpg")).toBe("https://cdn.example.test/products/a/b.jpg");
  });

  it("/api/media serves product photos with long caching; other keys and missing objects are 404", async () => {
    const storage = new MemoryStorage();
    setStorageOverride(storage);
    const key = `products/${randomUUID()}/${randomUUID()}.jpg`;
    await storage.put(key, new Uint8Array([0xff, 0xd8, 0xff, 1, 2]), "image/jpeg");
    const ok = await media.GET(new Request(`http://localhost/api/media/${key}`), ctx(key));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/jpeg");
    expect(ok.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 1, 2]));

    const missing = `products/${randomUUID()}/${randomUUID()}.png`;
    expect((await media.GET(new Request("http://localhost/x"), ctx(missing))).status).toBe(404);
    for (const bad of ["../../etc/passwd", `units/${randomUUID()}/${randomUUID()}.jpg`, `products/${randomUUID()}/x.svg`]) {
      expect((await media.GET(new Request("http://localhost/x"), ctx(bad))).status).toBe(404);
    }
    setStorageOverride(null);
    expect((await media.GET(new Request("http://localhost/x"), ctx(key))).status).toBe(404);
  });

  it("S3 client: path-style and virtual-host URLs, 404 = no object, signed requests", async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      urls.push(request.url);
      expect(request.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
      if (request.method === "GET" && request.url.endsWith("missing.jpg")) return new Response("", { status: 404 });
      return new Response(request.method === "GET" ? new Uint8Array([1, 2, 3]) : null, { status: 200, headers: { "content-type": "image/png" } });
    });
    const path = new S3Storage("https://storage.example.test/", "photos", "AKID", "SECRET", "auto", "path");
    await path.put("products/p/1.png", new Uint8Array([1]), "image/png");
    const virtual = new S3Storage("https://storage.example.test", "photos", "AKID", "SECRET", "auto", "virtual");
    const got = await virtual.get("products/p/1.png");
    expect(got?.contentType).toBe("image/png");
    expect(await virtual.get("products/p/missing.jpg")).toBeNull();
    expect(urls).toEqual([
      "https://storage.example.test/photos/products/p/1.png",
      "https://photos.storage.example.test/products/p/1.png",
      "https://photos.storage.example.test/products/p/missing.jpg",
    ]);
  });
});
