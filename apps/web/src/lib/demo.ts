// The public demo (docs/demo.md): the dashboard built with `vite build --mode demo`, where sample
// data (lib/sample) answers every API call. Code only it runs checks `import.meta.env.DEMO`, a
// constant from vite.config.ts, so the real dashboard's build drops it.
import type { FlagKey } from "@relayrunner/api-types";

/**
 * The flags that are on for everyone in production, and so in the demo. A flag left out stays off
 * there: add it when the feature is released, and drop it here when the flag is retired.
 */
export const DEMO_FLAGS: readonly FlagKey[] = ["billing", "overview"];

/** Where the demo sends someone who wants the real thing, or presses what needs an account. */
export const SIGN_UP_URL = "https://app.relayrunner.dev/login";
