// Modal-specific pieces of the Modal sandbox provider (src/sandboxes/modal.ts): the labels a
// workflow that names `relayrunner-modal` itself can add, the cache's names, and how long a full
// pool is waited out. Kept free of Durable Object APIs so they can be tested on their own.

// GitHub's runner image, the same version the container runners pin (apps/api/container/Dockerfile).
export const MODAL_RUNNER_IMAGE = "ghcr.io/actions/actions-runner:2.338.2";

// While the workspace's pool is full, try again this often, for up to this long.
export const FULL_RETRY_MS = 30_000;
export const FULL_WAIT_MS = 30 * 60_000;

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

/** Whether a start that found the pool full should try again, or give up. */
export function retryWhenFull(firstTriedAt: number, now: number): "retry" | "give_up" {
  return now - firstTriedAt < FULL_WAIT_MS ? "retry" : "give_up";
}

// The repo's Volume for volume mode, from its cache namespace (cacheVolumeName). A name of its own,
// because Volume v2 (which a `sync` inside the sandbox persists) can't reuse the earlier v1 Volumes.
export function cacheVolumeV2Name(namespace: string) {
  return `${namespace.replace(/^relayrunner-cache-/, "rr-cache-v2-")}`.slice(0, 64);
}
