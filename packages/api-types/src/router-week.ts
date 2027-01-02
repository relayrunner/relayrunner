// GET /api/workspaces/:id/router-week (apps/api/src/reports/router-week.ts). Times are epoch ms.
import type { UnroutableReason } from "./routing-health.ts";

export interface RouterWeekProvider {
  /** A provider's id, or `machine` for the workspace's own. */
  provider: string;
  jobs: number;
  /** What its jobs cost in millionths of a US dollar, or null when none of them has a known cost. */
  costMicros: number | null;
  /** Its jobs in each of `starts`' bars. */
  bars: number[];
}

/** The jobs one runner order routed: where they ran, what they cost and which couldn't run. */
export interface RouterWeek {
  from: number;
  to: number;
  /** When each bar starts, oldest first. */
  starts: number[];
  /** Jobs a runner ran. */
  jobs: number;
  costMicros: number | null;
  /** Most jobs first. */
  providers: RouterWeekProvider[];
  /** Jobs nothing in the order could take. */
  failed: number;
  reasons: UnroutableReason[];
}
