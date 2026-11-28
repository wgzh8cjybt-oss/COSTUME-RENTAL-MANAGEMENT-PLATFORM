/**
 * Minimal database contract used by every service. Services never import a driver directly, so the same
 * code runs on the Bun adapter (tests, scripts) and a Node adapter (Next.js) once one is added.
 *
 * Driver quirks every caller must respect:
 *  - Write jsonb parameters as `$n::text::jsonb` and pass JSON.stringify(value).
 *  - bigint and numeric come back as strings: cast to int in SQL (`count(*)::int`) or convert explicitly.
 *  - Never select `date` columns raw (the driver builds a Date in the process time zone): select `col::text`.
 */
export type Row = Record<string, unknown>;

export interface Queryable {
  query<T extends Row = Row>(text: string, params?: readonly unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  /** Runs fn in one transaction (READ COMMITTED). Commits when fn resolves, rolls back when it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** A database error with the SQLSTATE and constraint name extracted, whatever the driver is. */
export class DbError extends Error {
  readonly sqlState: string | undefined;
  readonly constraint: string | undefined;

  constructor(message: string, sqlState?: string, constraint?: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DbError";
    this.sqlState = sqlState;
    this.constraint = constraint;
  }
}

export const SqlState = {
  uniqueViolation: "23505",
  foreignKeyViolation: "23503",
  checkViolation: "23514",
  exclusionViolation: "23P01",
  serializationFailure: "40001",
  deadlockDetected: "40P01",
} as const;

export function isSqlState(err: unknown, ...codes: string[]): err is DbError {
  return err instanceof DbError && err.sqlState !== undefined && codes.includes(err.sqlState);
}

/** Errors that are safe to retry by re-running the whole transaction. */
export function isRetryableTxError(err: unknown): boolean {
  return isSqlState(err, SqlState.exclusionViolation, SqlState.serializationFailure, SqlState.deadlockDetected);
}
