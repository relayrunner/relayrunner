// Links a self-hosted dashboard points at its own pages, or leaves out, read at build time from
// VITE_* variables (docs/self-hosting.md). Unset keeps RelayRunner's own; an empty value leaves
// the link, and what depends on it, out.

/** `value` when set, `fallback` when unset, and null when set to empty. */
export function instanceLink(value: string | undefined, fallback: string): string | null {
  if (value === undefined) return fallback;
  return value.trim() || null;
}

const env = import.meta.env;

/** The status page behind the sidebar's status row and the incident banner. */
export const STATUS_PAGE_URL = instanceLink(
  env.VITE_STATUS_PAGE_URL,
  "https://status.relayrunner.dev",
);

/** The Terms of Service and Privacy Policy people agree to before using the dashboard. */
export const TERMS_URL = instanceLink(env.VITE_TERMS_URL, "https://relayrunner.dev/terms");
export const PRIVACY_URL = instanceLink(env.VITE_PRIVACY_URL, "https://relayrunner.dev/privacy");

/** The GitHub App that reads an org's billing when the main App can't (docs/github-app.md). */
export const SPEND_APP_SLUG = instanceLink(env.VITE_SPEND_APP_SLUG, "relayrunner-spend");
