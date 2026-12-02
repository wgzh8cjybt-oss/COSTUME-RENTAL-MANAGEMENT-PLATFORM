/** Business error with a stable code; user-facing text is resolved from i18n by code. */
export type DomainErrorCode =
  | "VALIDATION"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "SETTINGS_INCOMPLETE"
  | "UNAVAILABLE"
  /** The costume has no sale price: it can only be rented (D-066). */
  | "NOT_FOR_SALE"
  | "INVALID_TRANSITION"
  | "CONFLICT"
  | "TOO_SOON"
  | "RENTAL_TOO_SHORT"
  | "RENTAL_TOO_LONG"
  | "UNIT_NOT_READY"
  | "AMOUNT_EXCEEDS_BALANCE"
  | "NOT_ALLOWED_FOR_METHOD"
  | "WAYBILL_REQUIRED"
  | "INSPECTION_INCOMPLETE"
  | "UNAUTHENTICATED"
  | "NOT_CONFIGURED"
  /** Nova Poshta refused or did not answer (D-078); the message is theirs, `details.retryable` says if trying again helps. */
  | "NP_ERROR"
  /** A hand-over / shipment check found a wrong costume, TTN or recipient (D-092); `details.problems`. */
  | "CONTROL_MISMATCH"
  /** «Видано» / «Відправлено» goes through the check (D-092), not a plain status button. */
  | "CONTROL_REQUIRED"
  | "RATE_LIMITED";

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export function isDomainError(error: unknown, code?: DomainErrorCode): error is DomainError {
  return error instanceof DomainError && (code === undefined || error.code === code);
}
