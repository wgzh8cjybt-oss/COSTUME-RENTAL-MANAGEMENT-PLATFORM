import { SQL } from "bun";
import { DbError, type Db, type Queryable, type Row } from "./types";

interface RawDriverError {
  message?: string;
  errno?: string;
  constraint?: string;
}

/** Turns a raw Bun.SQL server error into a DbError; anything else is rethrown untouched. */
function rethrow(err: unknown): never {
  if (err instanceof DbError) throw err;
  if (err && typeof err === "object" && "errno" in err) {
    const e = err as RawDriverError;
    throw new DbError(e.message ?? "database error", e.errno, e.constraint, { cause: err });
  }
  throw err;
}

type UnsafeRunner = { unsafe(query: string, params?: unknown[]): Promise<unknown> };

function queryable(runner: UnsafeRunner): Queryable {
  return {
    async query<T extends Row = Row>(text: string, params: readonly unknown[] = []): Promise<T[]> {
      try {
        return (await runner.unsafe(text, [...params])) as T[];
      } catch (err) {
        return rethrow(err);
      }
    },
  };
}

/** Postgres adapter on top of Bun's built-in client. Used by tests and scripts that run on Bun. */
export function createBunDb(url: string, options: { max?: number } = {}): Db {
  const sql = new SQL({ url, max: options.max ?? 10 });
  return {
    ...queryable(sql),
    async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      try {
        return await sql.begin((tx) => fn(queryable(tx)));
      } catch (err) {
        return rethrow(err);
      }
    },
    close: () => sql.close(),
  };
}
