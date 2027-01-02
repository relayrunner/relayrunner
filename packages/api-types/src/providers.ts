// GET /api/providers and /api/providers/:provider (apps/api/src/reports/provider-report.ts and
// provider-trends.ts), as the dashboard reads them. Times are epoch ms; money is estimated USD.
import type { AccountState, RatePrices } from "@relayrunner/providers";
import type { Environment, Stat } from "./job-times.ts";

/** The percentiles a provider's trend charts. */
export const PERCENTILES = [50, 75, 90, 95, 99] as const;

export interface ProviderCounts {
  /** Jobs a runner finished, whatever their result. */
  jobs: number;
  /** Jobs that failed or timed out. Cancelled jobs count in neither. */
  failures: number;
  /** Minutes after rounding each job up: to the second for services that bill so, else to the minute. */
  billedMinutes: number;
  /** Estimated USD at list price, for the jobs on runner types with a known price. */
  cost: number;
  /** Jobs on runner types without a known price, left out of `cost`. */
  unpricedJobs: number;
  /** Jobs with a known wait between queued and started. */
  waits: number;
  /** Of those, the jobs a runner started within QUICK_START_MS. */
  quickStarts: number;
  /** Failed jobs the runner gave up on before any step ran, such as a runner that never came up. */
  runnerFailures: number;
}

export interface ProviderRunner extends Environment, ProviderCounts {
  stat: Stat;
  /** USD per minute at list price (a private repo's, for GitHub), or null when unknown. */
  perMinute: number | null;
}

export interface ProviderWorkflow {
  repository: string;
  workflow: string;
  jobs: number;
}

export interface ProviderReport extends ProviderCounts {
  provider: string;
  days: number;
  /** When the list prices were last checked. */
  pricesChecked: string;
  /** Estimated times across every runner type and successful job in the window. */
  stat: Stat;
  /** Busiest first. */
  runners: ProviderRunner[];
  /** The workflows with the most jobs here, busiest first, at most WORKFLOW_LIMIT. */
  workflows: ProviderWorkflow[];
  /** The provider's list prices, each with its history. Empty when it has none. */
  prices: RatePrices[];
}

export interface ProviderSummary extends ProviderCounts {
  provider: string;
  stat: Stat;
  /** Its runner types, busiest first. */
  runners: ProviderRunner[];
  /** Billed minutes in the window the trend compares with, or null when job_timing doesn't reach it. */
  priorBilledMinutes: number | null;
}

/** Billed minutes per provider in one stretch of the window. */
export interface ShareBucket {
  /** Epoch ms. */
  start: number;
  minutes: Record<string, number>;
}

export interface ProvidersOverview {
  days: number;
  pricesChecked: string;
  /** Providers with jobs in the window, busiest first. */
  providers: ProviderSummary[];
  /** How long each of `buckets` is: an hour, a day, or a week. 0 when not asked for. */
  bucketMs: number;
  /** Each provider's billed minutes over the window, oldest first. Empty when not asked for. */
  buckets: ShareBucket[];
}

/** GET /api/providers?view=minutes: the Providers page's chart and its totals, busiest first. */
export type ProviderMinutes = Pick<ProvidersOverview, "pricesChecked" | "bucketMs" | "buckets"> & {
  providers: Pick<ProviderSummary, "provider" | "billedMinutes">[];
};

export type Percentile = (typeof PERCENTILES)[number];

/** Milliseconds at each percentile, or null when the bar had fewer than MIN_VALUES. */
export type Percentiles = Record<`p${Percentile}`, number> | null;

export interface TrendPoint {
  /** Epoch ms. */
  start: number;
  jobs: number;
  /** Failed jobs the runner gave up on before any step ran. */
  runnerFailures: number;
  /** From queued to started, for every job with both. */
  wait: Percentiles;
  /** From started to completed, for successful jobs, like the rest of the page's times. */
  run: Percentiles;
}

export interface TrendRunner extends Environment {
  jobs: number;
  points: TrendPoint[];
}

export interface ProviderTrends {
  bucketMs: number;
  /** The busiest TREND_RUNNERS runner types, busiest first. */
  runners: TrendRunner[];
}

/**
 * What disconnecting a provider changes in a workspace (GET and POST
 * /api/workspaces/:id/providers/:provider/disconnect). Past jobs, reports and synced usage stay.
 */
export interface ProviderDisconnect {
  provider: string;
  /**
   * The runner orders with a step for it: the workspace's (repository and router null), repos' own,
   * and router configs' (`router`, the config's name).
   */
  orders: {
    repository: string | null;
    router?: string;
    /** Its steps there, which go. */
    steps: number;
    /** No step would be left on without it, so it can't go until another step is added. */
    lastOn: boolean;
  }[];
  /** Auto jobs set to try it first, which go back to the order as it is. */
  firstJobs: number;
  /**
   * Jobs whose relay names its labels, which the Router stops sending there. `only`: the relay
   * names no other provider, so the job can't route until its relay changes.
   */
  pinnedJobs: { repository: string; workflow: string | null; job: string; only: boolean }[];
  /** A token or sign-in RelayRunner keeps for it, which is deleted. */
  account: boolean;
}

/** A step left in setting a provider up, in the order a person does them. */
export type ProviderSetupStep = "install_app" | "connect_account" | "add_step";

/**
 * How far a workspace has set up one runner cloud (GET /api/workspaces/:id/provider-setup), for
 * agents. The dashboard's provider pages work it out themselves (apps/web/src/features/provider).
 */
export interface ProviderSetupStatus {
  provider: string;
  name: string;
  /**
   * Its GitHub App: true when the org installed it or jobs ran there lately, false when not, null
   * when GitHub can't say (a personal account). Absent for a provider with no app, such as Modal,
   * which RelayRunner starts runners in itself.
   */
  app?: boolean | null;
  /**
   * The account RelayRunner reads its billing and limits through, or starts runners in: connected,
   * rejected (the provider stopped accepting the token), or none. Absent when it has none to link.
   */
  account?: AccountState;
  /** Its account links through the provider's own sign-in, besides a pasted token. */
  signIn?: boolean;
  /** Its steps in the workspace's runner order, 1-based. */
  steps: number[];
  /** Repositories that still have an order of their own with a step for it. */
  repoOrders: string[];
  /** What's left, first to last. */
  todo: ProviderSetupStep[];
  /** The dashboard page where a person installs its app and links its account. */
  url: string;
}

export interface ProviderSetup {
  /**
   * One provider when the request named it; otherwise each provider with any part set up: its app,
   * its account, a step in an order, or jobs there lately.
   */
  providers: ProviderSetupStatus[];
}
