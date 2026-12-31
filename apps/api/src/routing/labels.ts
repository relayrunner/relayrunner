// The labels that send a job through RelayRunner, and the names of RelayRunner's own runners,
// shared by routing, the reports and the webhook consumer.

/** The `runs-on` label that routes a job through RelayRunner. */
export const RELAYRUNNER_LABEL = "relayrunner";

// GitHub matches runs-on labels case-insensitively, so `RelayRunner` counts too.
export function usesRelayRunner(labels: string[]) {
  return labels.some((label) => label.toLowerCase() === RELAYRUNNER_LABEL);
}

export const ROUTE_LABEL_PREFIX = "rr-";
// 12 lowercase hex characters.
const ROUTE_LABEL = /^rr-([0-9a-f]{12})$/;

export const routeLabel = (routeId: string) => `${ROUTE_LABEL_PREFIX}${routeId}`;

/** The route id of the first `rr-<route id>` label, or null. GitHub labels ignore case. */
export function routeIdFromLabels(labels: string[]): string | null {
  for (const label of labels) {
    const match = ROUTE_LABEL.exec(label.toLowerCase());
    if (match) return match[1];
  }
  return null;
}

// The runners that take a stuck job off a hosted provider (src/routing/provider-takeover.ts).
export const TAKEOVER_RUNNER_PREFIX = "relayrunner-move-";

/** The name of the runner that takes a job over. */
export const takeoverRunnerName = (jobId: number) => `${TAKEOVER_RUNNER_PREFIX}${jobId}`;

/** Whether a runner is one a takeover registered (for this job or another). */
export const isTakeoverRunner = (name: string) => name.startsWith(TAKEOVER_RUNNER_PREFIX);

/** The job a takeover's runner was registered for, from its name. Null for any other runner. */
export const takeoverJobId = (name: string) =>
  isTakeoverRunner(name) ? Number(name.slice(TAKEOVER_RUNNER_PREFIX.length)) : null;

/** Whether the runner that took a job is another job's takeover, which ended it by mistake. */
export const isOtherTakeoverRunner = (name: string, jobId: number) =>
  isTakeoverRunner(name) && name !== takeoverRunnerName(jobId);

/** Whether two names are one job's: a called workflow's job is also listed under its caller's ("build / test"). */
export const sameJobName = (a: string, b: string) =>
  a === b || a.endsWith(` / ${b}`) || b.endsWith(` / ${a}`);
