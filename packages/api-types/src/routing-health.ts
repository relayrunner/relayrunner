// Jobs the Router couldn't route: a workspace's report (apps/api/src/reports/unroutable.ts) and the
// operator Routing page (apps/api/src/operator/admin-routing.ts).
import type { SkipReason } from "@relayrunner/activity";

/** A pick that stopped before the runner order, because of how the install or repo is set up. */
export type SetupReason =
  | "install_suspended"
  | "no_repo_access"
  | "runner_group"
  | "unreadable_job"
  // The relay asked for a router config the workspace doesn't have.
  | "unknown_router"
  | "other";

/** What kept one relay from routing. */
export type FailureReason =
  | { kind: "routing"; provider: string; reason: SkipReason }
  | { kind: "setup"; provider: null; reason: SetupReason };

/**
 * Why a relay couldn't route. `routing`: the pick walked the runner order and every step was
 * skipped; `provider` is the step's key and `reason` its skip reason (or `not_in_order` for a
 * provider the relay set that the order leaves out). `setup`: the pick stopped before the order,
 * because of how the install or repo is set up.
 */
export type ReasonKey =
  | { kind: "routing"; provider: string; reason: string }
  | { kind: "setup"; provider: null; reason: SetupReason };

export type ReasonCount = ReasonKey & { count: number };

export interface FailedJob {
  /** Epoch ms. */
  at: number;
  repository: string | null;
  runId: number | null;
  runAttempt: number | null;
  workflow: string | null;
  job: string | null;
}

export type UnroutableReason = FailureReason & {
  count: number;
  /** The most recent job that failed for this reason. */
  latest: FailedJob;
};

export interface UnroutableReport {
  from: number;
  to: number;
  /** Relays that couldn't route in the window. */
  failed: number;
  /**
   * What stopped most of them, to start a headline ("build-mac was paused"), and how many it
   * stopped. Null when no cause accounts for at least half, or there's nothing more specific to say.
   */
  cause: { text: string; count: number } | null;
  /** Most first. */
  reasons: UnroutableReason[];
}

export type RoutingRange = "24h" | "7d";

export interface RoutingBucket {
  start: string;
  /** Relays that got a runner right away. */
  routed: number;
  /** Relays that queued for a full machine's slot. */
  queued: number;
  unroutable: number;
  /** The most jobs waiting for a machine at once during the bucket. */
  peakWaiting: number;
  /** p95 of how long the bucket's machine jobs waited to start, or null when none started. */
  p95WaitMs: number | null;
}

export interface RoutingWorkspace {
  id: string;
  name: string;
  slug: string;
  relays: number;
  queued: number;
  unroutable: number;
  p95WaitMs: number | null;
  /** The most common reason its relays couldn't route, or null when none failed. */
  topReason: ReasonKey | null;
}

export interface RoutingHealth {
  range: RoutingRange;
  from: string;
  to: string;
  bucketMs: number;
  totals: {
    relays: number;
    routed: number;
    queued: number;
    unroutable: number;
    unroutableWorkspaces: number;
    p95WaitMs: number | null;
    /** Jobs queued on a machine's label that no runner has started. */
    waitingNow: number;
    oldestWaitingMs: number | null;
  };
  buckets: RoutingBucket[];
  /** Most common first. */
  reasons: ReasonCount[];
  /** Workspaces with relays in the window: failures first, then the longest waits. */
  workspaces: RoutingWorkspace[];
}
