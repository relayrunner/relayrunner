/** What a visitor's browser lets PostHog do. Shared by the site and the dashboard. */
import { CHOICE_PATH, OFF_COOKIE, rootCookie } from "./choice.ts";
import { REGION_PATH, type Region } from "./region.ts";

const TIMEOUT_MS = 2000;

/** Global Privacy Control. */
export function privacySignal(): boolean {
  return (
    typeof navigator !== "undefined" &&
    (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true
  );
}

/** Whether someone turned analytics off in this browser. */
export function analyticsOff(): boolean {
  return typeof document !== "undefined" && document.cookie.split("; ").includes(`${OFF_COOKIE}=1`);
}

const isPostHogKey = (key: string) => key.startsWith("ph_phc_");

function postHogCookies(): string[] {
  if (typeof document === "undefined") return [];
  return document.cookie
    .split("; ")
    .map((cookie) => cookie.split("=")[0]!)
    .filter(isPostHogKey);
}

/** Deletes the ID PostHog stored in this browser, if any. */
export function forgetVisitor() {
  for (const name of postHogCookies())
    document.cookie = `${name}=; Max-Age=0; ${rootCookie(location.hostname)}`;
  try {
    for (const storage of [localStorage, sessionStorage])
      for (const key of Object.keys(storage)) if (isPostHogKey(key)) storage.removeItem(key);
  } catch {
    // Storage is blocked, so there's nothing in it.
  }
}

/** Saves someone's choice in this browser. Turning analytics off also deletes the ID. */
export async function saveAnalyticsOff(off: boolean) {
  const response = await fetch(`${CHOICE_PATH}?off=${off ? 1 : 0}`, { method: "POST" });
  if (!response.ok) throw new Error(`Saving the choice answered ${response.status}`);
  if (off) forgetVisitor();
}

/**
 * Whether PostHog may use a cookie here. When the answer is late or missing, only if it already has
 * one, which an earlier answer allowed: going cookieless would delete the visitor's ID.
 */
export async function readCookiesAllowed(fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetcher(REGION_PATH, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const { cookies } = (await response.json()) as Partial<Region>;
    if (response.ok && typeof cookies === "boolean") return cookies;
  } catch {
    // Late, offline or not JSON.
  }
  return postHogCookies().length > 0;
}
