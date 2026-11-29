import { AwsClient } from "aws4fetch";

/**
 * Object storage for photos (S3 API; Cloudflare R2 in production, D-022).
 * Real implementation only — when S3_* variables are missing, `getStorage()` returns null and the
 * bots say "photo storage is not configured yet". Tests use an in-memory implementation.
 */
export interface ObjectStorage {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
}

export class S3Storage implements ObjectStorage {
  private readonly client: AwsClient;

  constructor(
    private readonly endpoint: string,
    private readonly bucket: string,
    accessKeyId: string,
    secretAccessKey: string,
    region: string,
  ) {
    this.client = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region });
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    const url = `${this.endpoint.replace(/\/$/, "")}/${this.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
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
  return new S3Storage(S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION || "auto");
}
