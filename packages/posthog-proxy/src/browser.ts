/** What a visitor's browser lets PostHog do. Shared by the site and the dashboard. */
import { ANALYTICS_DOMAINS } from "./hosts.ts";
import { REGION_PATH, type Region } from "./region.ts";

const OFF_COOKIE = "rr_analytics_off";
const TIMEOUT_MS = 2000;

/** Global Privacy Control. */
export function privacySignal(): boolean {
  return (
    typeof navigator !== "undefined" &&
    (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true
  );
}

/** Whether someone turned analytics off in this browser, on the site or in the dashboard. */
export function analyticsOff(): boolean {
  return typeof document !== "undefined" && document.cookie.split("; ").includes(`${OFF_COOKIE}=1`);
}

/** Cookie attributes for the root domain, which the site and the dashboard share. */
function onRootDomain() {
  const root = ANALYTICS_DOMAINS.find(
    (domain) => location.hostname === domain || location.hostname.endsWith(`.${domain}`),
  );
  return `; Path=/; SameSite=Lax${root ? `; Domain=${root}; Secure` : ""}`;
}

/** Deletes the ID PostHog stored in this browser, if any. */
export function forgetVisitor() {
  const ours = (key: string) => key.startsWith("ph_phc_");
  for (const cookie of document.cookie.split("; ")) {
    const name = cookie.split("=")[0]!;
    if (ours(name)) document.cookie = `${name}=; Max-Age=0${onRootDomain()}`;
  }
  try {
    for (const storage of [localStorage, sessionStorage])
      for (const key of Object.keys(storage)) if (ours(key)) storage.removeItem(key);
  } catch {
    // Storage is blocked, so there's nothing in it.
  }
}

/** Saves the choice for the site and the dashboard. Turning analytics off also deletes the ID. */
export function setAnalyticsOff(off: boolean) {
  const maxAge = off ? 60 * 60 * 24 * 365 : 0;
  document.cookie = `${OFF_COOKIE}=1; Max-Age=${maxAge}${onRootDomain()}`;
  if (off) forgetVisitor();
}

/** Whether PostHog may use a cookie here. False when the answer is late or missing. */
export async function readCookiesAllowed(fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetcher(REGION_PATH, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return false;
    return ((await response.json()) as Partial<Region>).cookies === true;
  } catch {
    return false;
  }
}
