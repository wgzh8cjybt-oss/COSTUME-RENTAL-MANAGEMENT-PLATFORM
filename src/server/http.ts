import { DomainError, type DomainErrorCode } from "./errors";

/** Maps business errors to HTTP. Internal errors are logged, never leaked to clients. */
const STATUS: Record<DomainErrorCode, number> = {
  VALIDATION: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNAVAILABLE: 409,
  NOT_FOR_SALE: 409,
  INVALID_TRANSITION: 409,
  UNIT_NOT_READY: 409,
  AMOUNT_EXCEEDS_BALANCE: 409,
  NOT_ALLOWED_FOR_METHOD: 409,
  WAYBILL_REQUIRED: 409,
  INSPECTION_INCOMPLETE: 409,
  CONTROL_MISMATCH: 409,
  CONTROL_REQUIRED: 409,
  TOO_SOON: 422,
  RENTAL_TOO_SHORT: 422,
  RENTAL_TOO_LONG: 422,
  RATE_LIMITED: 429,
  SETTINGS_INCOMPLETE: 503,
  NOT_CONFIGURED: 503,
  NP_ERROR: 502,
};

export function errorResponse(error: unknown): Response {
  if (error instanceof DomainError) {
    return Response.json(
      { error: { code: error.code, message: error.message, details: error.details ?? null } },
      { status: STATUS[error.code] },
    );
  }
  console.error("Unhandled API error", error);
  return Response.json({ error: { code: "INTERNAL", message: "Internal error" } }, { status: 500 });
}

/** JSON.stringify-safe: BigInt → string. */
export function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), {
    ...init,
    headers: { "content-type": "application/json; charset=utf-8", ...(init?.headers ?? {}) },
  });
}

export function route<A extends unknown[]>(fn: (...args: A) => Promise<Response>) {
  return async (...args: A): Promise<Response> => {
    try {
      return await fn(...args);
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new DomainError("VALIDATION", "Body must be valid JSON");
  }
}
