import { DomainError } from "./errors";

/**
 * In-memory fixed-window rate limiter (single app process on one VPS — D-010).
 * TODO(stage 7): move to PostgreSQL if the app runs in several processes.
 */
const buckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(key: string, limit: number, windowMs: number, now = Date.now()): void {
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    if (buckets.size > 50_000) {
      for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    }
    return;
  }
  bucket.count++;
  if (bucket.count > limit) {
    throw new DomainError("RATE_LIMITED", "Too many requests", { retryAfterMs: bucket.resetAt - now });
  }
}

export function clientIp(request: Request): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
}
