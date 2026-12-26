// Tells a database's errors apart by their words. No imports, so db/retry.ts and db/watch.ts can both
// use it.

/**
 * D1's "D1 DB is overloaded" ("Requests queued for too long", "Too many requests queued"), or
 * Postgres with no connection to spare, by its own words or Hyperdrive's. Also when Drizzle wraps it
 * as the cause of its "Failed query" error.
 */
export const isOverloaded = (error: unknown) =>
  causedBy(
    error,
    /D1 DB is overloaded|too many clients already|remaining connection slots|waiting for an open slot|acquire a connection from the pool/i,
  );

/**
 * Postgres going away for a moment: a dropped connection, a restart, or a failover, when the old
 * primary only takes reads.
 */
const POSTGRES_AWAY =
  /connection terminated|terminating connection|the database system is|timeout expired|not queryable|ECONNRE(SET|FUSED)|server connection attempt failed|in a read-only transaction/i;

/**
 * An overload, or one of the errors Cloudflare's D1 docs list as safe to retry: "internal error"
 * (seen with a reference id while D1 stalls for a few seconds), a lost connection, or the database
 * object resetting under it. Or Postgres going away for a moment.
 */
export const isRetryable = (error: unknown) =>
  isOverloaded(error) ||
  causedBy(error, POSTGRES_AWAY) ||
  causedBy(
    error,
    /internal error; reference|network connection lost|transient issue|object to be reset|reset because its code was updated/i,
  );

const unsaved = new WeakSet<object>();

/** Marks the error of a write that the database certainly didn't keep, so it can run again. */
export function markUnsaved(error: unknown) {
  if (error instanceof Error) unsaved.add(error);
  return error;
}

/** Whether a write that failed can run again. Never on D1, which may have kept it. */
export const isRetryableWrite = (error: unknown) =>
  error instanceof Error && unsaved.has(error) && isRetryable(error);

/**
 * Whether the error, or one of its causes, matches: Drizzle wraps the database's own error as the
 * cause of its "Failed query" one. A thrown non-Error matches on its text. The code counts too: a
 * connection refused on every address of a host has no message.
 */
export function causedBy(error: unknown, pattern: RegExp, depth = 0): boolean {
  if (!(error instanceof Error)) return depth === 0 && pattern.test(String(error));
  if (depth > 3) return false;
  const { message, code } = error as Error & { code?: unknown };
  return (
    pattern.test(message) || pattern.test(String(code)) || causedBy(error.cause, pattern, depth + 1)
  );
}

// The database's own error. Drizzle's, around it, holds every value in the query, and people's
// names and emails don't belong in the logs.
export function rootCause(error: unknown): unknown {
  return error instanceof Error && error.cause ? rootCause(error.cause) : error;
}

/**
 * Whether the error is about a row and not the connection: a value Postgres can't hold (SQLSTATE
 * class 22), a constraint (23), a limit such as an index entry's size (54), or JSON in D1 that
 * doesn't parse.
 */
export function isRefusedRow(error: unknown) {
  const cause = rootCause(error);
  const { code } = (cause ?? {}) as { code?: unknown };
  return cause instanceof SyntaxError || (typeof code === "string" && /^(22|23|54)/.test(code));
}
