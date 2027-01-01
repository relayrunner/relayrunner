/**
 * Whether PostHog may keep its ID in a cookie, by the visitor's country. Where the law asks for
 * consent first, the site and dashboard stay cookieless instead of showing a banner.
 */

/** Answered here, on every host that forwards `/ingest`, instead of going to PostHog. */
export const REGION_PATH = "/ingest/region";

export interface Region {
  cookies: boolean;
}

const CONSENT_FIRST = new Set(
  [
    // European Union
    "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE",
    // Rest of the EEA, Switzerland, the UK and its neighbors with the same rules
    "IS LI NO CH GB GG JE IM GI",
    // EU members' territories that have a country code of their own
    "AX GF GP MF MQ RE YT BL NC PF PM WF",
    // Only Quebec asks for consent first, but a country is all we look at
    "CA",
  ].flatMap((codes) => codes.split(" ")),
);

/** False for a country Cloudflare can't place: none, "XX", or "T1" for Tor. */
export function cookiesAllowed(country: string | null | undefined): boolean {
  if (!country || !/^[A-Z]{2}$/.test(country) || country === "XX") return false;
  return !CONSENT_FIRST.has(country);
}

/** The answer to a request for REGION_PATH. */
export function regionResponse(request: Request): Response {
  const { cf } = request as { cf?: { country?: string } };
  const region: Region = { cookies: cookiesAllowed(cf?.country) };
  return Response.json(region, { headers: { "Cache-Control": "no-store" } });
}
