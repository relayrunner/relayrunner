// Where a visitor came from, passed on with their GitHub sign-in or App install so the API can save
// it for a new account (@relayrunner/signup-source). Kept in memory only.
import { formatSource, SOURCE_PARAM } from "@relayrunner/signup-source";
import { carrySource, takeSource } from "@relayrunner/signup-source/browser";

let carried: string | null = null;

/** Reads the source from the URL. Runs before the router does, since it cleans the address bar. */
export function startSignupSource() {
  // GitHub sends people back here after a sign-in or an install, so it's no source by itself.
  const source = takeSource(["github.com"]);
  if (!source) return;
  carried = formatSource(source);
  if (import.meta.env.DEMO) carrySource(source);
}

/** For signIn.social's `additionalData`, which comes back to the API in the OAuth state. */
export const signupSourceData = () => (carried ? { source: carried } : undefined);

/** `path` with the source added, for a link that leaves the page and may come back to sign up. */
export function withSignupSource(path: string) {
  if (!carried) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${SOURCE_PARAM}=${encodeURIComponent(carried)}`;
}
