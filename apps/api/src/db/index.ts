import { drizzle } from "drizzle-orm/d1";
import { causedBy } from "./errors.ts";
import { retryOverloadedReads } from "./retry.ts";
import * as schema from "./schema.ts";

export function createDb(d1: D1Database | D1DatabaseSession) {
  // Drizzle's D1 driver only calls prepare() and batch(), which a session has too.
  return drizzle(retryOverloadedReads(d1), { schema });
}

export type Db = ReturnType<typeof createDb>;

/**
 * A D1 session that may read from a nearby read replica
 * (https://developers.cloudflare.com/d1/best-practices/read-replication/), for background work whose
 * reads can be a few seconds behind: the hourly signals, job types and digests, and operators'
 * reports. D1 picks the copy, often the primary when it's the nearest, so this is no reason to
 * leave a slow query slow. Writes still go to the primary, and the session's later reads see them.
 * Anything that reads a row another request has just written stays on `createDb(env.DB)`.
 */
export function createReplicaDb(d1: D1Database) {
  return createDb(d1.withSession("first-unconstrained"));
}
export { schema };

/**
 * Whether an error, D1's or Postgres's, is a table that doesn't exist yet. Migrations and the deploy both run on merge,
 * so code that reads or writes a new table can land first.
 */
export const isMissingTable = (error: unknown) =>
  causedBy(error, /no such table|^relation "[^"]+" does not exist/);

/** A query naming a column its migration hasn't added yet: a read's or a write's error. */
export const isMissingColumn = (error: unknown) =>
  causedBy(error, /no such column|has no column named|^column .+ does not exist/);

/**
 * A Drizzle query as a raw D1 statement, for a `$client.batch` that also carries hand-written SQL,
 * which Drizzle's own batch can't.
 */
export function prepare(db: Db, query: { toSQL(): { sql: string; params: unknown[] } }) {
  const built = query.toSQL();
  return db.$client.prepare(built.sql).bind(...built.params);
}
