// GET /api/usage/route-outcomes (apps/api/src/reports/route-outcomes.ts). Times are epoch ms.
import type { MoveReason } from "@relayrunner/activity";

export interface OutcomeCounts {
  /** Runs that took the first step that fits them. */
  first: number;
  /** Runs that went further down the order because a step that fits them couldn't take them. */
  movedOn: number;
  /** Runs that queued for a slot on a full machine. */
  waited: number;
  /** Runs nothing in the order could take. */
  failed: number;
}

export interface OutcomeBucket extends OutcomeCounts {
  /** Epoch ms. */
  start: number;
}

export interface RouteOutcomes extends OutcomeCounts {
  from: number;
  to: number;
  bucketMs: number;
  runs: number;
  /** Why runs moved on, most first. Each run counts once, for the first step it moved past. */
  reasons: { reason: MoveReason; count: number }[];
  buckets: OutcomeBucket[];
}
