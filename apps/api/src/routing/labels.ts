// The labels that send a job through RelayRunner, and the names of RelayRunner's own runners,
// shared by routing, the reports and the webhook consumer.

/** The `runs-on` label that routes a job through RelayRunner. */
export const RELAYRUNNER_LABEL = "relayrunner";

// GitHub matches runs-on labels case-insensitively, so `RelayRunner` counts too.
export function usesRelayRunner(labels: string[]) {
  return labels.some((label) => label.toLowerCase() === RELAYRUNNER_LABEL);
}

// The runners that take a stuck job off a hosted provider (src/routing/provider-takeover.ts).
export const TAKEOVER_RUNNER_PREFIX = "relayrunner-move-";

/** The name of the runner that takes a job over. */
export const takeoverRunnerName = (jobId: number) => `${TAKEOVER_RUNNER_PREFIX}${jobId}`;

/** Whether a runner is one a takeover registered (for this job or another). */
export const isTakeoverRunner = (name: string) => name.startsWith(TAKEOVER_RUNNER_PREFIX);

/** Whether the runner that took a job is another job's takeover, which ended it by mistake. */
export const isOtherTakeoverRunner = (name: string, jobId: number) =>
  isTakeoverRunner(name) && name !== takeoverRunnerName(jobId);
