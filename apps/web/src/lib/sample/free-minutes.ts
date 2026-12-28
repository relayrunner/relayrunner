// A provider's free minutes for the dev preview (lib/sample/answers.ts), like GET
// /api/providers/:provider/minutes.
import {
  FREE_MINUTES,
  type FreeMinutesProvider,
  nextReset,
  periodStart,
} from "@relayrunner/runner-order";
import type { FreeMinutes } from "../free-minutes.ts";

/** Dev-preview data: `connected` a workspace partway through its free minutes. */
export function sampleFreeMinutes(
  provider: FreeMinutesProvider,
  connected: boolean,
  day?: number,
): FreeMinutes {
  const now = new Date();
  return {
    status: connected ? "ok" : "not_available",
    reason: connected ? null : "not_connected",
    accountLogin: connected ? "acme" : "",
    quotaMinutes: FREE_MINUTES[provider],
    usedMinutes: connected
      ? provider === "blacksmith"
        ? 2140
        : provider === "checklane"
          ? 840
          : 1260
      : 0,
    burnRatePerHour: connected && provider === "blacksmith" ? 24 : null,
    cycleStart: periodStart(now.getTime(), day).toISOString(),
    resetsAt: nextReset(now.getTime(), day).toISOString(),
    ...(connected && (provider === "groundbox" || provider === "avrea") && { resetReported: true }),
    syncedAt: connected ? new Date(now.getTime() - 20 * 60_000).toISOString() : null,
    // Some of Blacksmith's from jobs that ask for it by name, past the router.
    ...(connected && provider === "blacksmith"
      ? {
          direct: {
            minutes: 640,
            jobs: [
              { repository: "acme/api", workflow: "Deploy", job: "migrate", minutes: 410 },
              { repository: "acme/app", workflow: "Nightly", job: "e2e", minutes: 230 },
            ],
          },
        }
      : {}),
    ...(provider === "groundbox" ? { held: null, ciSpentUsd: connected ? 0 : null } : {}),
  };
}
