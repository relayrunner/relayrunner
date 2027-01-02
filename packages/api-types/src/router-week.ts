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
/** A job in a workflow that used the order. */
export interface RouterUseJob {
  /** The job as its workflow file names it, or as GitHub shows it. */
  name: string;
  /** Its name on GitHub, or null when it didn't run in the window. */
  shown: string | null;
  /** Its row in the workspace's auto jobs (auto-jobs.ts), when it has one. */
  autoJobId: number | null;
  runs: number;
  lastAt: number;
  /** On a router config's: its relay names no router, and its repo is linked to this one. */
  unnamed?: true;
}

/** A workflow whose jobs used the order, in the window or in the month before it ended. */
export interface RouterUse {
  repositoryId: number;
  repository: string;
  /** Its name. */
  workflow: string;
  /** Its file, such as `ci.yml`, or null when GitHub didn't say. */
  file: string | null;
  /** Busiest first. */
  jobs: RouterUseJob[];
  /** Its jobs' runs in the window. */
  runs: number;
  lastAt: number;
}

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
  /** The workflows that use the order, most recently run first. */
  uses: RouterUse[];
}
