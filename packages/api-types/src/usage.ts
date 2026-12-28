// The Usage pages (apps/api/src/ingest/job-timings.ts, reports/job-type-times.ts,
// checks/free-checks.ts, providers/minutes/*). Money is estimated USD.
import type { Environment, JobType } from "./job-times.ts";
import type { PartTimes, SetupItem } from "./phases.ts";
import type { RoutedTotals } from "./router-flow.ts";

/** The per-job sums a usage row carries. */
export const USAGE_COUNTERS = [
  "jobs",
  "shortJobs",
  "runSeconds",
  "billedMinutes",
  "shortBilledMinutes",
  "cost",
  "shortCost",
  "roundingCost",
] as const;
export type UsageCounters = Record<(typeof USAGE_COUNTERS)[number], number>;

export interface UsageRow extends UsageCounters {
  /** The runner environment's key, as on Performance › Runners. */
  key: string;
  label: string;
  /** The runner's size, when its label or machine says. */
  size?: Environment["size"];
  /** USD per minute in a private repo. */
  perMinute: number;
}

export interface UsageReport {
  days: number;
  shortJobSeconds: number;
  /**
   * runSeconds: time the jobs ran. billedMinutes: after rounding each job up to the
   * minute, or to the second where the provider bills so. shortBilledMinutes: the billed minutes of
   * jobs under a minute. cost, shortCost: estimated USD after free
   * public-repo minutes. roundingCost: what rounding up added on top of the time run.
   */
  totals: UsageCounters;
  /** The jobs' minutes with every job rounded up to a whole one, as `routed` counts minutes. */
  wholeMinutes: number;
  byRunner: UsageRow[];
  /** Repos with the most short-job cost first. */
  byRepository: {
    repository: string;
    private: boolean | null;
    jobs: number;
    shortJobs: number;
    shortCost: number;
  }[];
  /**
   * How long the jobs ran, shortest first: jobs under `under` seconds and at least the previous
   * bucket's, the last (`under: null`) the rest. Read from jobs' own rows only, so a range past
   * RAW_RETENTION_DAYS has fewer jobs here than in `totals`.
   */
  lengths: { under: number | null; jobs: number }[];
  /** The jobs and minutes RelayRunner routed, with the range before for the trend. */
  routed: RoutedTotals;
}

/** Where a job's type came from: the repo's relayrunner.yml, the dashboard, its name, or AI. */
export type JobTypeSource = "repo" | "dashboard" | "name" | "ai";

export type JobTypeTime = {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  /** The job's name; a matrix job's legs are added up under their shared name. */
  job: string;
  /**
   * A built-in type, or a custom type's name when someone set one. Null until the model has read
   * the job, or when it wasn't sure.
   */
  type: JobType | (string & {}) | null;
  typeBy: JobTypeSource | null;
  runs: number;
  /** Run time, from a runner taking the job to it finishing. */
  ms: number;
  /** Run time in the prior window, when raw timings still go back that far. */
  priorMs: number | null;
  /** Run time on each day of the window, oldest first. */
  byDay: number[];
  /** Runs in the window that reported their steps, and those steps' time by part. */
  stepped: number;
  parts: PartTimes;
  /** The setup the job has a cache step for (see sortSteps). */
  cached: SetupItem[];
};

export type JobTypeTimes = {
  days: number;
  /** The first day's local midnight, in epoch ms. */
  start: number;
  /** Whether the classifier may read this workspace's jobs. */
  ai: boolean;
  /** Whether each job has priorMs. */
  compare: boolean;
  /** The most run time first. */
  jobs: JobTypeTime[];
};

export interface FreeCheckSavings {
  days: number;
  /** The runner and rate each check is priced at. */
  runner: { label: string; perMinute: number };
  /** Check runs, each one billed minute saved, public repos included. */
  checks: number;
  /** USD, after free public-repo minutes. */
  savedCost: number;
  /** Each kind of check ("PR title", "Lint"), the most runs first. */
  byCheck: { check: string; checks: number; savedCost: number }[];
  /** Repos with the most checks first. */
  byRepository: {
    repository: string;
    private: boolean | null;
    checks: number;
    savedCost: number;
  }[];
}

export type AccountUsageReason =
  // An enterprise org, and the App isn't installed on its enterprise.
  | "enterprise"
  // The App is on the enterprise, but GitHub refused its billing: the enterprise owner hasn't
  // accepted the App's enterprise billing permission.
  | "enterprise_permission"
  | "missing_permission"
  // A personal account whose owner has no usable sign-in token in this workspace: they aren't a
  // member, never signed in, or their token stopped refreshing. Signing in again fixes it.
  | "sign_in_needed"
  | "unknown_plan"
  | "not_read_yet"
  | "error";

/** Included Actions minutes for a GitHub Enterprise Cloud enterprise, shared by all its orgs. */
export const ENTERPRISE_QUOTA_MINUTES = 50_000;

/**
 * The same during a GitHub Enterprise Cloud trial
 * (https://docs.github.com/en/enterprise-cloud@latest/admin/overview/setting-up-a-trial-of-github-enterprise-cloud).
 */
export const ENTERPRISE_TRIAL_QUOTA_MINUTES = 3000;

/**
 * Whether GitHub bills the account's jobs once its included minutes are used up. A trial's
 * enterprise may have no billing set up, and GitHub may refuse its jobs instead: only billed
 * overage says otherwise.
 */
export const billsPastQuota = (
  usage: Pick<AccountUsage, "enterpriseTrialEndsAt" | "overageAmount">,
) => !usage.enterpriseTrialEndsAt || usage.overageAmount > 0;

/** The most included minutes a workspace can say its plan has. */
export const MAX_INCLUDED_MINUTES = 10_000_000;

/** An account's included minutes: the plan's usual number, and the workspace's own when it set one. */
export interface IncludedMinutesSetting {
  // What `own` was set for: the plan's name, or `enterprise:<account id>`. On another plan it
  // doesn't count.
  plan: string;
  // What GitHub includes with the plan. Null for a plan we don't know.
  default: number | null;
  own: number | null;
}

/** One GitHub account's Actions usage this cycle, as GET /api/usage/actions and #117 read it. */
export interface AccountUsage {
  installationId: number;
  accountLogin: string;
  accountType: string;
  status: "ok" | "not_available";
  // Why it's not available; null when status is "ok".
  reason: AccountUsageReason | null;
  plan: string | null;
  // What the account's minutes are judged against: a trial's, else the workspace's own number, else
  // the plan's. See `includedMinutes`.
  quotaMinutes: number | null;
  // Private-repo (and unknown-repo) Actions minutes this cycle, in Linux 2-core minutes.
  usedMinutes: number;
  // USD, private and unknown repos, this cycle, before discounts.
  grossAmount: number;
  // USD GitHub billed this cycle for Actions, all repos: minutes past the quota and storage past
  // its included GB-hours. What a GitHub-hosted spend cap counts.
  netAmount: number;
  // The part of netAmount billed for minutes. Above 0 means the account went past its quota.
  overageAmount: number;
  // Minutes per hour over the last two hours of readings; null with too few readings.
  burnRatePerHour: number | null;
  budget: { amountUsd: number; preventFurtherUsage: boolean } | null;
  cycleStart: string;
  readAt: string | null;
  // Whether the org installed the RelayRunner Spend App, which reads its billing. Null for a
  // personal account, whose billing is read with its owner's sign-in instead.
  spendApp: boolean | null;
  // The enterprise whose shared minutes these are (its slug), when the org is in one we read.
  // Every number above is then the enterprise's.
  enterprise: string | null;
  // With `enterprise`: when its GitHub Enterprise trial stops counting, while an owner or admin has
  // said it's on one. quotaMinutes is then the trial's. Null otherwise.
  enterpriseTrialEndsAt?: string | null;
  // The included minutes an owner or admin can change. Null when no number would help: the plan
  // isn't known yet, or it's an enterprise's whose usage we can't read.
  includedMinutes?: IncludedMinutesSetting | null;
  // With `enterprise`: this org's own share of the enterprise's used minutes. Only on the
  // dashboard's reads (withProjection).
  orgUsedMinutes?: number;
  // Where the cycle is headed at the recent pace. Only on the dashboard's reads (withProjection),
  // not routing's; null without a quota or on the cycle's first day.
  projection?: MinutesProjection | null;
}

export type MinutesOutlook =
  // The included minutes run out before the reset; GitHub bills jobs after that.
  | "runs_out"
  // Already past the included minutes this cycle.
  | "over"
  // At least SURPLUS_SHARE of the minutes will go unused.
  | "surplus"
  // Most of the minutes get used, and they last.
  | "on_track";

export interface MinutesProjection {
  outlook: MinutesOutlook;
  // Quota minutes a day at the current pace (weekday and weekend averaged over a week).
  minutesPerDay: number;
  // Quota minutes used by the reset at this pace.
  projectedMinutes: number;
  // When the included minutes run out, for "runs_out". Null otherwise.
  runsOutAt: string | null;
  // When the cycle resets: the first of next month, UTC.
  resetsAt: string;
}

/** Free minutes used by jobs that skipped the router, and the jobs that used the most. */
export interface DirectMinutes {
  minutes: number;
  jobs: {
    repository: string | null;
    workflow: string | null;
    job: string | null;
    minutes: number;
  }[];
}

/** What a workspace used so far this UTC month (apps/api/src/usage-meter.ts). */
export interface UsageMeter {
  /** "YYYY-MM". */
  month: string;
  /** Relays the Router answered this month and this UTC day. */
  relays: number;
  relaysToday: number;
  /** Jobs the Router sent to a runner. */
  routedJobs: number;
  /** Finished jobs stored, routed or not. */
  storedJobs: number;
}

/** A plan the workspace is trying for free and hasn't subscribed to. */
export interface PlanTrial {
  /** The plan's name, such as "Paid". */
  plan: string;
  /** ISO. */
  endsAt: string;
}

/** GET /api/usage/plan: the workspace's plan, the limits it counts against, and its meter. */
export interface PlanUsage {
  plan: string;
  /** The plan's name, such as "Free". */
  name: string;
  /** When the plan ends (ISO), or null when it has no end or its subscription renews. */
  endsAt: string | null;
  /** Whether that end is a free trial's, rather than a canceled subscription's. */
  trial: boolean;
  /** Whether an operator set the workspace's own limits in place of its plan's. */
  ownLimits: boolean;
  /** Whether the workspace has a Stripe customer, so the billing portal can open. */
  billingAccount: boolean;
  limits: PlanUsageLimits;
  /**
   * The paid plan the workspace can subscribe to, or null when none would help. During a trial it's
   * the plan to stay on, and `firstCharge` (ISO) is when the trial's free days run out; null is
   * right away.
   */
  upgrade: { name: string; limits: PlanUsageLimits; firstCharge: string | null } | null;
  meter: UsageMeter;
}

/** Null is no limit. */
export interface PlanUsageLimits {
  relaysPerMinute: number | null;
  relaysPerDay: number | null;
  /** Whether jobs keep routing past the daily limit. */
  relaysPerDaySoft: boolean;
  jobsPerMonth: number | null;
}
