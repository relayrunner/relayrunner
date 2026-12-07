// Modal runners (prototype, behind the `provider-modal` flag): a real runner in the workspace's own
// Modal account for jobs that ask for `runs-on: relayrunner-modal`. Each queued job gets a
// ModalRunner Durable Object (src/durable-objects/modal-runner.ts), which mints a one-job JIT runner
// on that label and asks the workspace's Modal launcher (src/durable-objects/modal-launcher.ts) to
// start a sandbox with it. The sandbox runs GitHub's runner, takes one job and exits. Kept free of
// Durable Object APIs so the decisions can be tested on their own.

import { hasLabels } from "./routing.ts";

// The `runs-on` label a job uses to run in Modal.
export const MODAL_LABEL = "relayrunner-modal";

// GitHub's runner image, the same version the container runners pin (apps/api/container/Dockerfile).
export const MODAL_RUNNER_IMAGE = "ghcr.io/actions/actions-runner:2.338.2";
// One size for now: 2 CPU, 4 GiB.
export const MODAL_CPU = 2;
export const MODAL_MEMORY_MIB = 4096;
// Modal ends the sandbox after this long, job included.
export const MODAL_TIMEOUT_MS = 60 * 60_000;

// While the workspace's pool is full, try again this often, for up to this long.
export const FULL_RETRY_MS = 30_000;
export const FULL_WAIT_MS = 30 * 60_000;

export const usesModalRunner = (labels: string[]) => hasLabels(labels, [MODAL_LABEL]);

// Tags on the sandbox's GitHub runner name, so it shows which job it was for.
export const modalRunnerName = (jobId: number) => `relayrunner-modal-${jobId}`;

/** Whether a start that found the pool full should try again, or give up. */
export function retryWhenFull(firstTriedAt: number, now: number): "retry" | "give_up" {
  return now - firstTriedAt < FULL_WAIT_MS ? "retry" : "give_up";
}
