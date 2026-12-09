// Modal-specific pieces of the Modal sandbox provider (src/sandboxes/modal.ts): the cache's names
// and how long a full pool is waited out. Kept free of Durable Object APIs so they can be tested on their own.

// While the workspace's pool is full, try again this often, for up to this long.
export const FULL_RETRY_MS = 30_000;
export const FULL_WAIT_MS = 30 * 60_000;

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

// The repo's branch caches (one folder per branch on one Volume), for jobs that save their branch's
// own cache. Apart from the repo's Volume, which those jobs only get read-only.
export function cacheBranchesVolumeName(namespace: string) {
  return `${namespace.replace(/^relayrunner-cache-/, "rr-cache-br-v2-")}`.slice(0, 64);
}
