/**
 * Where the site and dashboard send analytics from: production builds on RelayRunner's own
 * domains and their subdomains. Anyone else running a copy of this repo, on their own domain,
 * sends nothing to our PostHog project, and neither do localhost, workers.dev previews and the
 * staging dashboard (staging.relayrunner.dev, docs/staging.md).
 */
export const ANALYTICS_DOMAINS = ["relayrunner.dev", "relayrunner.app"];

/** Whether a page on `host` should send analytics, given whether it's a production build. */
export function analyticsEnabled(host: string, prod: boolean): boolean {
  if (!prod) return false;
  if (host === "staging.relayrunner.dev") return false;
  return ANALYTICS_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}
