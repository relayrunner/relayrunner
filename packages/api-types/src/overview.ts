// GET /api/overview (apps/api/src/reports/overview.ts): the Overview page's cards over the last N
// UTC days, all from signal_day rollups. Times are epoch ms; money is estimated USD at list price.

import type { Signal } from "./signals.ts";

export interface OverviewDay {
  /** The UTC midnight starting the day. */
  day: number;
  /** Job time percentiles, in ms, from run-time buckets. Null on days without jobs. */
  p50Ms: number | null;
  p95Ms: number | null;
  jobs: number;
  /** What the day's jobs cost past every included allowance, and what an allowance covered. */
  spend: number;
  covered: number;
}

export interface OverviewRunner {
  /** `machine`, `github`, `self-hosted`, `container`, `other`, or a provider's id. */
  runner: string;
  jobs: number;
  minutes: number;
  /** Share of the range's job minutes, 0 to 1. */
  share: number;
  /** List-price cost of its jobs, before included allowances. */
  cost: number;
  /**
   * The provider's included allowance in the range's last month, when it has one: what that
   * month's jobs used of it, both in USD at the 2 vCPU rate.
   */
  included: { usedUsd: number; allowanceUsd: number; minutes: number } | null;
}

export interface OverviewReport {
  days: number;
  /** Oldest first, one per day of the range. */
  byDay: OverviewDay[];
  jobTime: { p50Ms: number | null; p95Ms: number | null };
  spend: {
    /** Past included allowances. */
    total: number;
    /** Covered by included allowances. */
    covered: number;
    /** The same number of days just before, past allowances; null when the rollup doesn't go back that far. */
    previous: number | null;
  };
  runners: OverviewRunner[];
  /** Repos by list-price cost, most first, at most 5, with everything else summed in `other`. */
  repositories: { repository: string; cost: number; minutes: number }[];
  otherRepositories: { cost: number; minutes: number } | null;
  /** The Signals page's signals, the most time first, at most 4. */
  signals: Signal[];
  /** Signals over the threshold in all. */
  signalCount: number;
}
