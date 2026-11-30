import { AwsClient } from "aws4fetch";

/**
 * Object storage for photos (S3 API, D-022): Railway Storage Bucket in production (private — photos are
 * served by the app at /api/media/…, D-059) or any S3-compatible service (R2, MinIO).
 * Real implementation only — when S3_* variables are missing, `getStorage()` returns null and the
 * bots say "photo storage is not configured yet". Tests use an in-memory implementation.
 */
export type StoredObject = { body: ReadableStream<Uint8Array> | Uint8Array; contentType: string; size?: number };

export interface ObjectStorage {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  /** null when the object does not exist. */
  get?(key: string): Promise<StoredObject | null>;
}

export class S3Storage implements ObjectStorage {
  private readonly client: AwsClient;

  constructor(
    private readonly endpoint: string,
    private readonly bucket: string,
    accessKeyId: string,
    secretAccessKey: string,
    region: string,
    /** "path": endpoint/bucket/key; "virtual": bucket.endpoint-host/key (some providers require it). */
    private readonly urlStyle: "path" | "virtual" = "path",
  ) {
    this.client = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region });
  }

  private objectUrl(key: string): string {
    const path = key.split("/").map(encodeURIComponent).join("/");
    const base = this.endpoint.replace(/\/$/, "");
    if (this.urlStyle === "virtual") {
      const u = new URL(base);
      return `${u.protocol}//${this.bucket}.${u.host}/${path}`;
    }
    return `${base}/${this.bucket}/${path}`;
  }

  async get(key: string): Promise<StoredObject | null> {
    const res = await this.client.fetch(this.objectUrl(key), { method: "GET" });
    if (res.status === 404) return null;
    if (!res.ok || !res.body) throw new Error(`Storage read failed: HTTP ${res.status}`);
    const size = Number(res.headers.get("content-length") ?? "") || undefined;
    return { body: res.body, contentType: res.headers.get("content-type") ?? "application/octet-stream", size };
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    const url = this.objectUrl(key);
    const res = await this.client.fetch(url, {
      method: "PUT",
      body: body as unknown as BodyInit,
      headers: { "content-type": contentType },
    });
    if (!res.ok) throw new Error(`Storage upload failed: HTTP ${res.status}`);
  }
}

let override: ObjectStorage | null | undefined;

/** Tests only: replace the storage (undefined restores the env-based one). */
export function setStorageOverride(storage: ObjectStorage | null | undefined): void {
  override = storage;
}

export function getStorage(): ObjectStorage | null {
  if (override !== undefined) return override;
  const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION } = process.env;
  if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) return null;
  // R2 accepts "auto" as the region.
  const style = /virtual/i.test(process.env.S3_URL_STYLE ?? "") ? "virtual" : "path";
  return new S3Storage(S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION || "auto", style);
}
