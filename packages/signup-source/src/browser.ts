import { ANALYTICS_DOMAINS } from "@relayrunner/posthog-proxy/hosts";
import { formatSource, parseSource, SOURCE_PARAM, type SignupSource, toSource } from "./index.ts";

/** Whether two hosts are both ours, so a link between them isn't an arrival. */
function sameSite(a: string, b: string) {
  const ours = (host: string) =>
    ANALYTICS_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  return a === b || (ours(a) && ours(b));
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * Where the visitor on `href` came from: what the last page passed on, or else the page's campaign
 * tags and referrer. Null when they came from another of our pages that passed nothing on, or from
 * a host in `returnsFrom`, which sends people back to us.
 */
export function readSource(
  href: string,
  referrer: string,
  returnsFrom: string[] = [],
): SignupSource | null {
  const url = new URL(href);
  const carried = parseSource(url.searchParams.get(SOURCE_PARAM));
  if (carried) return carried;
  const from = hostOf(referrer);
  const external = from && !sameSite(from, url.hostname) && !returnsFrom.includes(from);
  // Launch sites and newsletters often tag links with `ref` alone.
  const tag = url.searchParams.get("utm_source") || url.searchParams.get("ref");
  if (from && !external && !tag) return null;
  return toSource({
    utm_source: tag,
    utm_medium: url.searchParams.get("utm_medium"),
    utm_campaign: url.searchParams.get("utm_campaign"),
    referrer: external ? from : null,
    page: `${url.hostname}${url.pathname}`,
  });
}

/**
 * This page's source, read once, with the parameter that carried it taken out of the address bar.
 * Null when the browser asks not to be tracked with Global Privacy Control.
 */
export function takeSource(returnsFrom?: string[]): SignupSource | null {
  const optedOut = (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
  const source = optedOut ? null : readSource(location.href, document.referrer, returnsFrom);
  const url = new URL(location.href);
  if (url.searchParams.has(SOURCE_PARAM)) {
    url.searchParams.delete(SOURCE_PARAM);
    history.replaceState(history.state, "", url);
  }
  return source;
}

/** `href` with the source added, or null for a link that shouldn't carry it. */
export function carryingHref(href: string, here: string, source: SignupSource): string | null {
  const url = new URL(href, here);
  const page = new URL(here);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // Our own pages, and the dashboard at app.<this site's root>.
  const dashboard = url.hostname === `app.${page.hostname}`;
  if (url.origin !== page.origin && !dashboard) return null;
  // A jump within the page, which another query would turn into a page load.
  if (url.hash && url.pathname === page.pathname && url.search === page.search) return null;
  // Files, such as /setup.md, and the API.
  if (/\.[a-z0-9]+$/i.test(url.pathname) || /^\/api(\/|$)/.test(url.pathname)) return null;
  url.searchParams.set(SOURCE_PARAM, formatSource(source));
  return url.href;
}

/**
 * Adds the source to a link as it's followed, and takes it back off once the browser has read it,
 * so a link someone copies stays clean.
 */
export function carrySource(source: SignupSource) {
  const follow = (event: MouseEvent) => {
    const link = (event.target as Element | null)?.closest?.("a[href]");
    if (event.defaultPrevented || !(link instanceof HTMLAnchorElement)) return;
    const original = link.getAttribute("href")!;
    const carrying = carryingHref(link.href, location.href, source);
    if (!carrying) return;
    link.setAttribute("href", carrying);
    setTimeout(() => link.setAttribute("href", original));
  };
  // On window, so it runs after the page's own handlers.
  window.addEventListener("click", follow);
  window.addEventListener("auxclick", follow);
}
