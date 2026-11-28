import type { z } from "zod";
import { DomainError } from "./errors";

/**
 * Validates service input. Invalid input becomes DomainError("VALIDATION") with field paths,
 * so bots and UI get one error shape for business and validation errors.
 */
export function parseInput<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new DomainError(
      "VALIDATION",
      "Invalid input",
      result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message, code: i.code })),
    );
  }
  return result.data;
}
