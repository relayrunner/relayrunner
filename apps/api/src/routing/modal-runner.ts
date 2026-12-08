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

// Experiment labels a `relayrunner-modal` job can add, so one workflow can try several setups side
// by side. The runner registers with all of the job's labels, so GitHub still hands it the job.
//   modal-image-<name>  start from an Image published under <name> in the workspace's Modal account
//   modal-vm            Modal's VM runtime instead of gVisor (what Modal recommends for Docker)
//   modal-docker        Modal's alpha Docker support on gVisor
//   modal-cache         mount a Modal Volume for the job's repo at /cache
//   modal-cache-snapshot  keep the repo's Docker data dir as a Modal directory snapshot, mounted
//                       before each job and re-taken after jobs that may save
//   modal-cache-agent   let the cache action mount and snapshot the paths a workflow names
//   modal-cache-save    let this job save the cache from any branch (normally only the default
//                       branch saves); for experiments on a feature branch
const IMAGE_PREFIX = "modal-image-";
const MODAL_CACHE_PATH = "/cache";

export interface ModalOptions {
  image: string | { name: string };
  runtime?: "vm";
  docker?: true;
  volumes?: Record<string, string>;
  cacheSave?: true;
  snapshotCache?: { name: string };
  cacheAgent?: { prefix: string };
}

/** The sandbox a job's labels ask for. Unknown labels are left for GitHub to match. */
export function modalOptions(labels: string[], repo: string): ModalOptions {
  const lower = labels.map((label) => label.toLowerCase());
  const named = lower.find((label) => label.startsWith(IMAGE_PREFIX))?.slice(IMAGE_PREFIX.length);
  return {
    image: named ? { name: named } : MODAL_RUNNER_IMAGE,
    ...(lower.includes("modal-vm") ? { runtime: "vm" as const } : {}),
    ...(lower.includes("modal-docker") ? { docker: true as const } : {}),
    ...(lower.includes("modal-cache")
      ? { volumes: { [MODAL_CACHE_PATH]: cacheVolumeName(repo) } }
      : {}),
    ...(lower.includes("modal-cache-snapshot")
      ? { snapshotCache: { name: cacheVolumeName(repo) } }
      : {}),
    ...(lower.includes("modal-cache-agent")
      ? { cacheAgent: { prefix: cacheVolumeName(repo) } }
      : {}),
    ...(lower.includes("modal-cache-save") ? { cacheSave: true as const } : {}),
  };
}

// One Volume per repo. Modal names allow letters, digits, `-`, `_` and `.`, up to 64 characters.
export function cacheVolumeName(repo: string) {
  const slug = repo
    .toLowerCase()
    .replace(/\//g, "--")
    .replace(/[^a-z0-9._-]/g, "-");
  return `relayrunner-cache-${slug}`.slice(0, 64);
}

// Tags on the sandbox's GitHub runner name, so it shows which job it was for.
export const modalRunnerName = (jobId: number) => `relayrunner-modal-${jobId}`;

/** Whether a start that found the pool full should try again, or give up. */
export function retryWhenFull(firstTriedAt: number, now: number): "retry" | "give_up" {
  return now - firstTriedAt < FULL_WAIT_MS ? "retry" : "give_up";
}
