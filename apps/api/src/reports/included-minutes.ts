// What providers' plans include each month before they bill, for the Overview page's spend: GitHub's
// 2,000 or 3,000 minutes by plan, and each runner cloud's plan allowances from its plans.json
// (Blacksmith's 3,000 2-vCPU minutes, Avrea's $12 credit, Tuist's macOS and Linux minutes apart).
// A job those covered cost the workspace nothing, so the Overview counts them in the order jobs
// ran and takes what they covered off each job's list price.
//
// A runner cloud's allowance counts when every account gets it (its plans charge no fee), or when
// RelayRunner knows the workspace's plan, as Groundbox's connection reads it. Every month is the
// UTC calendar month, or starts on the day someone set for the provider
// (src/providers/minutes/reset-days.ts). The count only sees the jobs of the installation the Overview
// reads, so an account several GitHub orgs share uses its allowance faster than this count does.
import {
  type Allowance,
  type HostedProviderId,
  includedAllowances,
  PLANS,
  type Platform,
  type RunnerPlatform,
  twoVcpuMinute,
} from "@relayrunner/providers";
import { DEFAULT_RESET_DAY, periodStart } from "@relayrunner/runner-order";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { LINUX_MINUTE_USD, PLAN_QUOTA_MINUTES } from "../providers/minutes/actions-billing.ts";
import { resetDays } from "../providers/minutes/reset-days.ts";
import {
  accountQuotaPlan,
  includedMinutesRow,
  ownMinutes,
} from "../providers/minutes/included-minutes-setting.ts";
import type { JobOs } from "./runner-rates.ts";

/** One allowance a provider gives each month. */
export interface Pool {
  provider: string;
  /** Minutes a month, or a dollar credit (`usd`). */
  minutes: number | null;
  usd: number | null;
  /**
   * How a job uses it: an Allowance's unit, `usd` for a credit, or `github` for GitHub's, counted
   * in Linux 2-core minutes by price, on standard runners only.
   */
  unit: NonNullable<Allowance["unit"]> | "usd" | "github";
  /** The systems it covers, or null for every one. */
  platforms: readonly Platform[] | null;
  /** The day of the month it starts over (UTC). */
  resetDay: number;
  /** Systems whose minutes use it faster than `unit` counts, and by how much. */
  multipliers: Partial<Record<Platform, number>>;
}

/** A row of jobs as a pool reads it. */
export interface JobUse {
  provider: string;
  /** At list price. */
  cost: number;
  minutes: number;
  vcpus: number | undefined;
  platform: Platform;
  /** For GitHub: whether it ran on a standard runner, which its included minutes cover. */
  standard: boolean;
}

const PLATFORM: Record<RunnerPlatform | JobOs, Platform> = {
  linux: "x64",
  arm: "arm",
  windows: "win",
  "windows-arm": "win",
  macos: "mac",
};

/** The plans.json system a runner's system is. */
export const platformOf = (system: RunnerPlatform | JobOs): Platform => PLATFORM[system];

const poolOf = (provider: string, allowance: Allowance, resetDay = DEFAULT_RESET_DAY): Pool => ({
  provider,
  resetDay,
  minutes: allowance.minutes ?? null,
  usd: allowance.usd ?? null,
  unit: allowance.unit ?? "usd",
  platforms: allowance.platforms ?? null,
  multipliers: allowance.multipliers ?? {},
});

/**
 * The installation's allowances: GitHub's by the plan its billing read last found, or the number the
 * workspace set for it (none for an enterprise's, or an unknown plan with no number set), and each
 * runner cloud's, with `plans` naming the plan a provider says the workspace is on.
 */
export async function loadPools(
  db: Db,
  installationId: number,
  plans: Partial<Record<string, string | null>> = {},
): Promise<Pool[]> {
  const [[billing], ownRow, days, [jog]] = await Promise.all([
    db
      .select({ plan: schema.actionsBilling.plan })
      .from(schema.actionsBilling)
      .where(eq(schema.actionsBilling.installationId, installationId)),
    includedMinutesRow(db, installationId),
    resetDays(db, installationId).then(
      // Free minutes keep the provider's own date, whatever day is picked for its spend limit.
      ({ resetDays, reportedDays }) => ({ ...resetDays, ...reportedDays }),
    ),
    // A connected Jog's free minutes keep Jog's own calendar month, as the Router counts them.
    db
      .select({ workspaceId: schema.providerConnection.workspaceId })
      .from(schema.providerConnection)
      .innerJoin(schema.workspace, eq(schema.workspace.id, schema.providerConnection.workspaceId))
      .where(
        and(
          eq(schema.workspace.installationId, installationId),
          eq(schema.providerConnection.provider, "jog"),
        ),
      )
      .limit(1),
  ]);
  if (jog) delete days.jog;
  const plan = billing?.plan;
  const github =
    ownMinutes(ownRow, accountQuotaPlan(plan, ownRow)) ??
    (plan ? PLAN_QUOTA_MINUTES[plan] : undefined);
  const clouds = Object.keys(PLANS).flatMap((provider) =>
    includedAllowances(provider, plans[provider]).map((a) =>
      poolOf(provider, a, days[provider as HostedProviderId]),
    ),
  );
  return [
    ...(github
      ? [
          {
            provider: "github",
            minutes: github,
            usd: null,
            unit: "github",
            platforms: null,
            resetDay: DEFAULT_RESET_DAY,
            multipliers: {},
          } as const,
        ]
      : []),
    ...clouds,
  ];
}

/** How much of a pool a row of jobs uses: minutes, or dollars for a credit. */
export function poolUse(pool: Pool, job: JobUse): number {
  return unitUse(pool, job) * (pool.multipliers[job.platform] ?? 1);
}

function unitUse(pool: Pool, job: JobUse): number {
  const vcpuMinutes = (job.minutes * (job.vcpus ?? 2)) / 2;
  switch (pool.unit) {
    case "minute":
      return job.minutes;
    case "vcpu":
      return vcpuMinutes;
    case "price": {
      const rate = twoVcpuMinute(job.provider);
      return rate ? job.cost / rate : vcpuMinutes;
    }
    case "usd":
      return job.cost;
    case "github":
      return job.standard ? job.cost / LINUX_MINUTE_USD : 0;
  }
}

/**
 * A running count of each pool, month by month. Give it rows oldest first: for each, it returns
 * the pool the row drew on and the share of it (0 to 1) the month's allowance still covered, and
 * counts what it used.
 */
export function includedLedger(pools: Pool[]) {
  const used = new Map<string, number>();
  return (job: JobUse, at: number): { pool: number; share: number } | null => {
    const index = pools.findIndex(
      (p) => p.provider === job.provider && (!p.platforms || p.platforms.includes(job.platform)),
    );
    if (index < 0) return null;
    const pool = pools[index]!;
    const use = poolUse(pool, job);
    if (use <= 0) return { pool: index, share: 0 };
    const quota = pool.minutes ?? pool.usd ?? 0;
    const key = `${index}:${periodStart(at, pool.resetDay).getTime()}`;
    const before = used.get(key) ?? 0;
    used.set(key, before + use);
    return { pool: index, share: Math.min(use, Math.max(0, quota - before)) / use };
  };
}
