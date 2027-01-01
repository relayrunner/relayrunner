/**
 * Someone's choice to turn analytics off in their browser, kept in a cookie on the root domain so the
 * site and the dashboard both follow it. The Worker sets it because Safari deletes cookies that
 * scripts set after 7 days.
 */
import { ANALYTICS_DOMAINS } from "./hosts.ts";

/** Answered here, on every host that forwards `/ingest`: POST with `?off=1` or `?off=0`. */
export const CHOICE_PATH = "/ingest/choice";
export const OFF_COOKIE = "rr_analytics_off";
const YEAR_SECONDS = 60 * 60 * 24 * 365;

/** Cookie attributes for the root domain `hostname` is on. */
export function rootCookie(hostname: string): string {
  const root = ANALYTICS_DOMAINS.find(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
  );
  return `Path=/; SameSite=Lax${root ? `; Domain=${root}; Secure` : ""}`;
}

export function choiceResponse(request: Request): Response {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const url = new URL(request.url);
  const maxAge = url.searchParams.get("off") === "1" ? YEAR_SECONDS : 0;
  const cookie = `${OFF_COOKIE}=1; Max-Age=${maxAge}; ${rootCookie(url.hostname)}`;
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie } });
}
