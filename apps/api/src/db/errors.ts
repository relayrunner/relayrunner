// Tells a database's errors apart by their words. No imports, so db/retry.ts and db/watch.ts can both
// use it.

/**
 * D1's "D1 DB is overloaded" ("Requests queued for too long", "Too many requests queued"), also
 * when Drizzle wraps it as the cause of its "Failed query" error.
 */
export const isOverloaded = (error: unknown) => causedBy(error, /D1 DB is overloaded/i);

/**
 * An overload, or one of the errors Cloudflare's D1 docs list as safe to retry: "internal error"
 * (seen with a reference id while D1 stalls for a few seconds), a lost connection, or the database
 * object resetting under it.
 */
export const isRetryable = (error: unknown) =>
  causedBy(
    error,
    /D1 DB is overloaded|internal error; reference|network connection lost|transient issue|object to be reset|reset because its code was updated/i,
  );

/**
 * Whether the error, or one of its causes, matches: Drizzle wraps the database's own error as the
 * cause of its "Failed query" one. A thrown non-Error matches on its text.
 */
export function causedBy(error: unknown, pattern: RegExp, depth = 0): boolean {
  if (!(error instanceof Error)) return depth === 0 && pattern.test(String(error));
  if (depth > 3) return false;
  return pattern.test(error.message) || causedBy(error.cause, pattern, depth + 1);
}
