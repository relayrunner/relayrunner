import { drizzle } from "drizzle-orm/d1";
import { retryOverloadedReads } from "./retry.ts";
import * as schema from "./schema.ts";

export function createDb(d1: D1Database | D1DatabaseSession) {
  // Drizzle's D1 driver only calls prepare() and batch(), which a session has too.
  return drizzle(retryOverloadedReads(d1), { schema });
}

export type Db = ReturnType<typeof createDb>;
export { schema };

/**
 * Whether a D1 error is a table that doesn't exist yet. Migrations and the deploy both run on merge,
 * so code that reads or writes a new table can land first.
 */
export const isMissingTable = (error: unknown) => /no such table/.test(errorChain(error));

/** A query naming a column its migration hasn't added yet: a read's or a write's error. */
export const isMissingColumn = (error: unknown) =>
  /no such column|has no column named/.test(errorChain(error));

// An error with its causes: Drizzle wraps the database's own error in a "Failed query" one.
function errorChain(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined ? String(error) : `${String(error)}\n${errorChain(cause)}`;
}

/**
 * A Drizzle query as a raw D1 statement, for a `$client.batch` that also carries hand-written SQL,
 * which Drizzle's own batch can't.
 */
export function prepare(db: Db, query: { toSQL(): { sql: string; params: unknown[] } }) {
  const built = query.toSQL();
  return db.$client.prepare(built.sql).bind(...built.params);
}
