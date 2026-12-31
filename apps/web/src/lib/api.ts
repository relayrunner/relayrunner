import { AppError, parseError } from "@relayrunner/errors";
import { noteBuild } from "@/lib/build";

let errorListener: ((error: AppError, path: string) => void) | undefined;

/** Hears every non-2xx answer, such as a 401 that means the session ended (lib/session.ts). */
export function onApiError(listener: (error: AppError, path: string) => void) {
  errorListener = listener;
}

/**
 * Thin fetch wrapper for the gateway API (apps/api), served from /api on the
 * dashboard's origin. Sends cookies so Better Auth sessions apply.
 */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  // The public demo (lib/demo.ts) and the dev preview (VITE_AUTH_DISABLED) have no API behind them:
  // sample data answers instead. Checked as SAMPLE_DATA, not authDisabled, so the build drops the
  // sample module.
  if (import.meta.env.SAMPLE_DATA) {
    const { sampleAnswer } = await import("@/lib/sample/answers");
    return sampleAnswer(path, init) as T;
  }
  const res = await fetch(`/api${path}`, {
    credentials: "include",
    // Cloudflare Access answers an /api/admin call without its cookie with a redirect to its own
    // sign-in page, which the browser would block as cross-origin. Stop at the redirect instead.
    redirect: path.startsWith("/admin") ? "manual" : "follow",
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  noteBuild(res);
  if (res.type === "opaqueredirect") {
    const error = new AppError("ACCESS_REQUIRED");
    errorListener?.(error, path);
    throw error;
  }
  if (!res.ok) {
    const error = parseError(await res.json().catch(() => null), res.status);
    errorListener?.(error, path);
    throw error;
  }
  return (await res.json()) as T;
}

/**
 * Loads the page again through /admin/sign-in, which Cloudflare Access guards, so the browser gets
 * Access's sign-in and comes back to this page with its cookie.
 */
export function signInToAccess() {
  const back = window.location.pathname + window.location.search;
  window.location.assign(`/admin/sign-in?to=${encodeURIComponent(back)}`);
}

/** What went wrong, in words: the API's own message for an API error. */
export function errorText(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught);
}
