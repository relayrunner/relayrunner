// Decisions for sandbox-provider jobs (src/durable-objects/sandbox-runner.ts), kept free of Durable
// Object APIs so they can be tested on their own.
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";

// The provider ends a sandbox after this long, job included.
export const SANDBOX_TIMEOUT_MS = 60 * 60_000;

// Memory per vCPU, as GitHub's standard runners have it.
const MIB_PER_CPU = 2048;
export const memoryFor = (cpus: number) => cpus * MIB_PER_CPU;

/** The sandbox's GitHub runner name, so it shows which provider and job it was for. */
export const sandboxRunnerName = (provider: SandboxProviderId, jobId: number) =>
  `relayrunner-${provider}-${jobId}`;

/**
 * The fields of a workflow run that say whether its jobs may save a cache. A run's own `repository`
 * leaves out the default branch, so it comes from the repo.
 */
export interface RunTrust {
  event: string;
  head_branch: string | null;
  head_repository?: { full_name: string } | null;
  repository: { full_name: string };
}

// Events whose runs only ever run code already on a branch of the repo.
const SAVING_EVENTS = ["push", "schedule", "workflow_dispatch"];

/**
 * Whether a run's jobs may write the cache back: a push, schedule or manual run on the repo's
 * default branch, from the repo itself. Anything else (a pull request, a fork, another branch)
 * reads the cache but never changes it, so it can't poison what the default branch builds with.
 */
export function mayRoutedJobSave(run: RunTrust, defaultBranch: string, repo: string) {
  const own = (run.head_repository?.full_name ?? run.repository.full_name).toLowerCase();
  return (
    SAVING_EVENTS.includes(run.event) &&
    run.head_branch === defaultBranch &&
    own === repo.toLowerCase()
  );
}
