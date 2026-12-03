// Lets a test watch the Router's walks, to check the real code against the model in
// apps/api/specs/runner-pick/RunnerPick.tla (its conformance.test.ts). Nothing watches in production, so a walk only
// pays for one check that no watcher is set.

/** One walk of the runner order: every step it skipped, in order, and how it answered. */
export interface WalkedPick {
  // The RouteRequest the walk was given.
  request: object;
  // Every skipped step, including the ones a fallback's or a wait's decision leaves out.
  walked: readonly { key: string; reason: string; access?: { cause: string } | null }[];
  decision: { runner: string | null; step?: string };
}

let watcher: ((pick: WalkedPick) => void) | undefined;

/** Calls `watch` after each walk until the returned function is called. */
export function watchWalks(watch: (pick: WalkedPick) => void): () => void {
  watcher = watch;
  return () => {
    if (watcher === watch) watcher = undefined;
  };
}

/** Tells the watcher, if any, how a walk went. */
export function walked(pick: WalkedPick): void {
  watcher?.(pick);
}
