// Modal-specific pieces of the Modal sandbox provider (src/sandboxes/modal.ts): the cache Volumes'
// names and how long a full pool is waited out. Kept free of Durable Object APIs so they can be tested on their own.

// While the workspace's pool is full, try again this often, for up to this long.
export const FULL_RETRY_MS = 30_000;
export const FULL_WAIT_MS = 30 * 60_000;

/** Whether a start that found the pool full should try again, or give up. */
export function retryWhenFull(firstTriedAt: number, now: number): "retry" | "give_up" {
  return now - firstTriedAt < FULL_WAIT_MS ? "retry" : "give_up";
}

// The repo's cache Volumes in the workspace's Modal account, named so the account's owner can tell
// what they are: `relayrunner-repo-cache-<owner>--<repo>` holds the default branch's cache, and
// `relayrunner-branch-caches-<owner>--<repo>` a folder per branch. Modal names allow letters,
// digits, `-`, `_` and `.`, up to 64 characters; a longer name is cut and ends in a hash of the
// repo, so two long repo names can't share a Volume.
export const repoCacheVolumeName = (repo: string) => volumeName("relayrunner-repo-cache-", repo);
export const branchCachesVolumeName = (repo: string) =>
  volumeName("relayrunner-branch-caches-", repo);

const MAX_NAME = 64;

function volumeName(prefix: string, repo: string) {
  const slug = repo
    .toLowerCase()
    .replace(/\//g, "--")
    .replace(/[^a-z0-9._-]/g, "-");
  const name = prefix + slug;
  if (name.length <= MAX_NAME) return name;
  const hash = fnv1a(repo.toLowerCase());
  return `${name.slice(0, MAX_NAME - hash.length - 1)}-${hash}`;
}

// 32-bit FNV-1a, as 8 hex digits: short, stable, and enough to keep long repo names apart.
function fnv1a(text: string) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
