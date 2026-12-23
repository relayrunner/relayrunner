import { AsyncLocalStorage } from "node:async_hooks";
import { log } from "../log.ts";

// How long to wait before each retry of a read that D1 turned away. D1 sheds load in short bursts
// (a few seconds), so the later tries usually land after it clears. A read gets the first two;
// inside outlastOverload it goes on, repeating the last wait.
const RETRY_DELAYS_MS = [300, 1000, 2000, 4000, 8000];
const SHORT_RETRIES = 2;
// GitHub ends a claimed job as failed after 10 minutes without a renewal, which we don't send. This
// leaves the rest of that time to route a relay's jobs and answer.
export const OUTLAST_MS = 4 * 60_000;

const deadline = new AsyncLocalStorage<number>();

/**
 * Runs `work` with its D1 reads retried for up to 4 minutes instead of about a second, for work
 * that can't start over, such as routing a job GitHub has already handed over. Only the read that
 * failed is tried again, so nothing `work` has done is repeated. Inside another one, it keeps that
 * one's deadline. Another Durable Object doesn't see the deadline: pass it on (retryDeadline) for
 * that object to enter with `until`.
 */
export function outlastOverload<T>(
  work: () => Promise<T>,
  until = deadline.getStore() ?? Date.now() + OUTLAST_MS,
) {
  return deadline.run(until, work);
}

/** Gives the D1 reads in `work` only their short retries, for one the caller can do without. */
export const withoutOutlasting = <T>(work: () => Promise<T>) => deadline.run(0, work);

/** When the outlastOverload around the caller stops retrying, if there is one. */
export const retryDeadline = () => deadline.getStore();

/** Retries a write as reads are. Only for one that ends the same when D1 runs it twice. */
export const retryRepeatableWrite = <T>(write: () => PromiseLike<T>, table: string) =>
  retry(write, () => table);

/**
 * `d1` with its reads retried when D1 says it's overloaded or answers one of its transient errors
 * (isRetryable). Only SELECTs retry: D1 may have run a
 * write it reports as failed, and running it twice isn't safe. Statements stay D1's own objects,
 * with `bind` and the read methods replaced on each one, so `batch` still accepts them.
 */
export function retryOverloadedReads(d1: D1Database | D1DatabaseSession) {
  // Drizzle and `prepare()` below only call these two.
  return {
    prepare: (sql: string) => withRetries(d1.prepare(sql), sql),
    batch: (statements: D1PreparedStatement[]) => d1.batch(statements),
  } as D1Database;
}

function withRetries(statement: D1PreparedStatement, sql: string): D1PreparedStatement {
  if (!/^\s*select\b/i.test(sql)) return statement;
  const bind = statement.bind.bind(statement);
  statement.bind = (...values) => withRetries(bind(...values), sql);
  for (const method of ["all", "raw", "first", "run"] as const) {
    const call = (statement[method] as (...args: unknown[]) => Promise<unknown>).bind(statement);
    (statement[method] as unknown) = (...args: unknown[]) =>
      retry(
        () => call(...args),
        () => /\bfrom\s+"?(\w+)/i.exec(sql)?.[1],
      );
  }
  return statement;
}

async function retry<T>(query: () => PromiseLike<T>, table: () => string | undefined) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await query();
    } catch (error) {
      const again = attempt < SHORT_RETRIES || Date.now() < (deadline.getStore() ?? 0);
      if (!again || !isRetryable(error)) throw error;
      const delay = RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS.at(-1)!;
      // No error object here: a line with a stack would raise a Workers Issue for a read that
      // may still succeed.
      log.warn("d1.read_retried", "D1 read failed; retrying", {
        attempt: attempt + 1,
        reason: isOverloaded(error) ? "overloaded" : "transient",
        table: table(),
      });
      await new Promise((resolve) => setTimeout(resolve, delay * (0.75 + Math.random() / 2)));
    }
  }
}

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
