import { AsyncLocalStorage } from "node:async_hooks";
import { log } from "../log.ts";

// How long to wait before each retry of a read that D1 turned away. D1 sheds load in short bursts
// (a few seconds), so the later tries usually land after it clears. A read gets the first two;
// inside outlastOverload it goes on, repeating the last wait.
const RETRY_DELAYS_MS = [300, 1000, 2000, 4000, 8000];
const SHORT_RETRIES = 2;
// GitHub ends a claimed job as failed after 10 minutes without a renewal, which we don't send. This
// leaves the rest of that time to route a relay's jobs and answer. With the 4 minutes a pick runner
// may wait for its job, it also stays under the 15 minutes Cloudflare gives an alarm.
export const OUTLAST_MS = 8 * 60_000;

const deadline = new AsyncLocalStorage<number>();

/**
 * Runs `work` with its D1 reads retried for up to 8 minutes instead of about a second, for work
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

/** Retries work on D1 as reads are. Only for work that ends the same when it runs twice. */
export const retryRepeatable = <T>(work: () => PromiseLike<T>, table: string) =>
  retry(
    work,
    isRetryable,
    readRetried(() => table),
  );

/**
 * Calls another Durable Object until it answers or the outlastOverload around the caller stops
 * retrying, when the call fails on Cloudflare's side. `call` has to get a new stub each time (a
 * failed one stays broken), and may reach the object more than once: `again` is true after the
 * first try.
 */
export const retryObjectCall = <T>(call: (again: boolean) => Promise<T>, object: string) => {
  let again = false;
  const until = retryDeadline() ?? Infinity;
  return retry(
    () => {
      const answer = call(again);
      again = true;
      return answer;
    },
    // Past the deadline there's no time for even the short retries: the object may have used it all.
    (error) => Date.now() < until && isObjectRetryable(error),
    (attempt, error) =>
      log.warn("object.call_retried", "call to a Durable Object failed; retrying", {
        attempt,
        object,
        reason: error instanceof Error ? error.message : String(error),
      }),
  );
};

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
        isRetryable,
        readRetried(() => /\bfrom\s+"?(\w+)/i.exec(sql)?.[1]),
      );
  }
  return statement;
}

// No error object in either log line: one with a stack would raise a Workers Issue for work that may
// still succeed.
const readRetried = (table: () => string | undefined) => (attempt: number, error: unknown) =>
  log.warn("d1.read_retried", "D1 read failed; retrying", {
    attempt,
    reason: isOverloaded(error) ? "overloaded" : "transient",
    table: table(),
  });

async function retry<T>(
  work: () => PromiseLike<T>,
  retryable: (error: unknown) => boolean,
  retried: (attempt: number, error: unknown) => void,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const again = attempt < SHORT_RETRIES || Date.now() < (deadline.getStore() ?? 0);
      if (!again || !retryable(error)) throw error;
      const delay = RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS.at(-1)!;
      retried(attempt + 1, error);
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

// A Durable Object call that failed on Cloudflare's side: marked `retryable`, or one of the messages
// D1 shares, since the mark is lost when the error comes through another object. Not an overloaded
// object, which Cloudflare says not to call again.
function isObjectRetryable(error: unknown) {
  const { retryable, overloaded } = (error ?? {}) as { retryable?: boolean; overloaded?: boolean };
  return !overloaded && (retryable === true || isRetryable(error));
}

/**
 * Whether the error, or one of its causes, matches: Drizzle wraps the database's own error as the
 * cause of its "Failed query" one. A thrown non-Error matches on its text.
 */
export function causedBy(error: unknown, pattern: RegExp, depth = 0): boolean {
  if (!(error instanceof Error)) return depth === 0 && pattern.test(String(error));
  if (depth > 3) return false;
  return pattern.test(error.message) || causedBy(error.cause, pattern, depth + 1);
}
