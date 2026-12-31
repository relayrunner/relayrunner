import { GitHubError } from "./github/github-api.ts";
import { isRetryable } from "./db/errors.ts";

/**
 * A failure that trying again usually fixes: GitHub answering 5xx (an outage or a blip), a dropped
 * connection or a timeout, or D1 shedding load or stalling for a few seconds. Work that retries logs these as
 * warnings and keeps `error` for when it gives up, so a short outage upstream doesn't alert.
 */
export function isTransient(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > 3) return false;
  if (error instanceof GitHubError) return error.status >= 500;
  if (isRetryable(error)) return true;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  if (
    /network connection lost|connection (reset|refused|timed out)|fetch failed/i.test(error.message)
  )
    return true;
  return isTransient(error.cause, depth + 1);
}

/**
 * isTransient for an error a Durable Object call threw. It arrives as a plain Error that keeps its
 * own fields but not its class, so a GitHubError is told by its status. An AppError has a status
 * too, and a code.
 */
export function isTransientOverRpc(error: unknown): boolean {
  if (isTransient(error)) return true;
  if (!(error instanceof Error) || "code" in error) return false;
  const { status } = error as Error & { status?: unknown };
  return typeof status === "number" && status >= 500;
}
