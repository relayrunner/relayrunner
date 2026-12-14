/**
 * The Overview page (GET /api/overview): job time p50/p95, spend net of included minutes, runner
 * mix, spend by repo and the top signals over the last N UTC days. Everything comes from signal_day,
 * which the hourly signals rollup (src/reports/signals.ts) already keeps per day, plus its
 * `by-runner` and `run-time` rows (src/reports/overview-rows.ts), so a page load reads a few rows
 * per day and never a single job.
 *
 * Included minutes: GitHub's plan minutes and the free minutes of the providers that have them
 * (FREE_MINUTES), each turned into dollars at the provider's 2 vCPU Linux rate. Each UTC calendar
 * month's jobs on that runner use the allowance up, oldest day first, and only the rest counts as
 * spend. A month that starts before the range is read from its first day so the allowance is
 * already spent where it was. This counts only jobs RelayRunner sees, so it can come out lower than
 * the provider's own count.
 */
import { FREE_MINUTES, type FreeMinutesProvider } from "@relayrunner/runner-order";
import { BASE_BOOK, githubRate, twoVcpuMinute } from "@relayrunner/providers";
import type { OverviewDay, OverviewReport, OverviewRunner } from "@relayrunner/api-types";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { PLAN_QUOTA_MINUTES } from "../providers/minutes/actions-billing.ts";
import { DAY_MS } from "../time.ts";
import { BY_RUNNER, RUN_TIME, bucketQuantile, type RunTimeBuckets } from "./overview-rows.ts";
import { type DayRange, signalsReport } from "./signals.ts";

const day = schema.signalDay;
const TOP_REPOS = 5;
const TOP_SIGNALS = 4;

/** The UTC midnight starting the calendar month `ms` falls in. */
export function monthStart(ms: number) {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

/** USD of included usage per calendar month, per runner, for the installation. */
export async function allowances(db: Db, installationId: number) {
  const [billing] = await db
    .select({ plan: schema.actionsBilling.plan })
    .from(schema.actionsBilling)
    .where(eq(schema.actionsBilling.installationId, installationId));
  // Every GitHub plan includes at least Free's minutes, so an unknown plan counts those.
  const githubMinutes = PLAN_QUOTA_MINUTES[billing?.plan ?? ""] ?? PLAN_QUOTA_MINUTES.free!;
  const result = new Map<string, { usd: number; minutes: number }>();
  const githubMinute = githubRate(BASE_BOOK, "linux-2-core") ?? 0;
  result.set("github", { usd: githubMinutes * githubMinute, minutes: githubMinutes });
  for (const [provider, minutes] of Object.entries(FREE_MINUTES) as [
    FreeMinutesProvider,
    number,
  ][]) {
    const perMinute = twoVcpuMinute(provider);
    if (perMinute) result.set(provider, { usd: minutes * perMinute, minutes });
  }
  return result;
}

type DayRow = {
  day: number;
  signal: string;
  repository: string;
  subject: string;
  count: number;
  runMs: number;
  cost: number;
};

export async function overviewReport(
  db: Db,
  workspace: { id: string; installationId: number | null },
  range: DayRange,
): Promise<OverviewReport> {
  const days = Math.round((range.end - range.start) / DAY_MS);
  const dayStarts = Array.from({ length: days }, (_, i) => range.start + i * DAY_MS);
  const { installationId } = workspace;
  if (installationId === null) return empty(days, dayStarts);
  const from = Math.min(range.priorStart, monthStart(range.priorStart));
  const [rows, allowed, signals] = await Promise.all([
    db
      .select({
        day: sql<number>`${day.day}`,
        signal: day.signal,
        repository: day.repositoryFullName,
        subject: day.subject,
        count: day.count,
        runMs: day.runMs,
        cost: day.cost,
      })
      .from(day)
      .where(
        and(
          eq(day.installationId, installationId),
          gte(day.day, new Date(from)),
          lt(day.day, new Date(range.end)),
          inArray(day.signal, ["total", BY_RUNNER, RUN_TIME]),
        ),
      ) as Promise<DayRow[]>,
    allowances(db, installationId),
    signalsReport(db, workspace, range, { breakdown: false }),
  ]);
  return build(rows, allowed, range, dayStarts, signals);
}

export function build(
  rows: DayRow[],
  allowed: Map<string, { usd: number; minutes: number }>,
  range: DayRange,
  dayStarts: number[],
  signals: Awaited<ReturnType<typeof signalsReport>>,
): OverviewReport {
  const days = dayStarts.length;
  // Per day: list cost by runner, the 'total' cost, and run-time buckets.
  const runnerCost = new Map<number, Map<string, number>>();
  const totalCost = new Map<number, number>();
  const buckets = new Map<number, RunTimeBuckets>();
  const allBuckets: RunTimeBuckets = new Map();
  const runners = new Map<string, { jobs: number; runMs: number; cost: number }>();
  const repos = new Map<string, { cost: number; runMs: number }>();
  const inRange = (at: number) => at >= range.start && at < range.end;
  for (const row of rows) {
    const at = Number(row.day);
    const cost = Number(row.cost);
    if (row.signal === "total") {
      totalCost.set(at, (totalCost.get(at) ?? 0) + cost);
      if (inRange(at)) {
        const repo = repos.get(row.repository) ?? { cost: 0, runMs: 0 };
        repo.cost += cost;
        repo.runMs += Number(row.runMs);
        repos.set(row.repository, repo);
      }
    } else if (row.signal === BY_RUNNER) {
      const perDay = runnerCost.get(at) ?? new Map<string, number>();
      perDay.set(row.subject, (perDay.get(row.subject) ?? 0) + cost);
      runnerCost.set(at, perDay);
      if (inRange(at)) {
        const runner = runners.get(row.subject) ?? { jobs: 0, runMs: 0, cost: 0 };
        runner.jobs += Number(row.count);
        runner.runMs += Number(row.runMs);
        runner.cost += cost;
        runners.set(row.subject, runner);
      }
    } else if (row.signal === RUN_TIME && inRange(at)) {
      const perDay = buckets.get(at) ?? new Map();
      for (const into of [perDay, allBuckets]) {
        const bucket = into.get(row.subject) ?? { jobs: 0, runMs: 0 };
        bucket.jobs += Number(row.count);
        bucket.runMs += Number(row.runMs);
        into.set(row.subject, bucket);
      }
      buckets.set(at, perDay);
    }
  }

  // Walk every day from the first row on, using each month's allowances up in order.
  const spendOf = new Map<number, { spend: number; covered: number }>();
  const usedThisMonth = new Map<string, number>();
  const lastMonthUse = new Map<string, number>();
  const lastMonth = monthStart(range.end - DAY_MS);
  const allDays = [...new Set([...runnerCost.keys(), ...totalCost.keys()])].sort((a, b) => a - b);
  let month = -1;
  for (const at of allDays) {
    if (monthStart(at) !== month) {
      month = monthStart(at);
      usedThisMonth.clear();
    }
    const perRunner = runnerCost.get(at);
    let spend = 0;
    let covered = 0;
    if (!perRunner) {
      // Days rolled up before runner rows existed: no allowance known to apply.
      spend = totalCost.get(at) ?? 0;
    } else {
      for (const [runner, cost] of perRunner) {
        const allowance = allowed.get(runner)?.usd ?? 0;
        const used = usedThisMonth.get(runner) ?? 0;
        const cover = Math.min(cost, Math.max(0, allowance - used));
        usedThisMonth.set(runner, used + cost);
        if (month === lastMonth) lastMonthUse.set(runner, used + cost);
        covered += cover;
        spend += cost - cover;
      }
    }
    spendOf.set(at, { spend, covered });
  }

  const byDay: OverviewDay[] = dayStarts.map((at) => {
    const perDay = buckets.get(at) ?? new Map();
    const jobs = [...perDay.values()].reduce((sum, b) => sum + b.jobs, 0);
    const money = spendOf.get(at) ?? { spend: 0, covered: 0 };
    return {
      day: at,
      p50Ms: bucketQuantile(perDay, 0.5),
      p95Ms: bucketQuantile(perDay, 0.95),
      jobs,
      spend: cents(money.spend),
      covered: cents(money.covered),
    };
  });
  const sumOver = (start: number, end: number, key: "spend" | "covered") =>
    [...spendOf].reduce((sum, [at, v]) => (at >= start && at < end ? sum + v[key] : sum), 0);
  const firstRow = allDays[0];
  const previous =
    firstRow !== undefined && firstRow <= range.priorStart
      ? cents(sumOver(range.priorStart, range.start, "spend"))
      : null;

  const totalMs = [...runners.values()].reduce((sum, r) => sum + r.runMs, 0);
  const runnerList: OverviewRunner[] = [...runners]
    .map(([runner, sums]) => {
      const allowance = allowed.get(runner);
      return {
        runner,
        jobs: sums.jobs,
        minutes: Math.round(sums.runMs / 60_000),
        share: totalMs ? sums.runMs / totalMs : 0,
        cost: cents(sums.cost),
        included: allowance
          ? {
              usedUsd: cents(Math.min(lastMonthUse.get(runner) ?? 0, allowance.usd)),
              allowanceUsd: cents(allowance.usd),
              minutes: allowance.minutes,
            }
          : null,
      };
    })
    .sort((a, b) => b.share - a.share);

  const repoList = [...repos]
    .map(([repository, sums]) => ({
      repository,
      cost: cents(sums.cost),
      minutes: Math.round(sums.runMs / 60_000),
    }))
    .sort((a, b) => b.cost - a.cost || b.minutes - a.minutes);
  const rest = repoList.slice(TOP_REPOS);
  return {
    days,
    byDay,
    jobTime: { p50Ms: bucketQuantile(allBuckets, 0.5), p95Ms: bucketQuantile(allBuckets, 0.95) },
    spend: {
      total: cents(sumOver(range.start, range.end, "spend")),
      covered: cents(sumOver(range.start, range.end, "covered")),
      previous,
    },
    runners: runnerList,
    repositories: repoList.slice(0, TOP_REPOS),
    otherRepositories: rest.length
      ? {
          cost: cents(rest.reduce((sum, r) => sum + r.cost, 0)),
          minutes: rest.reduce((sum, r) => sum + r.minutes, 0),
        }
      : null,
    signals: signals.signals.slice(0, TOP_SIGNALS),
    signalCount: signals.signals.length,
  };
}

const cents = (usd: number) => Math.round(usd * 100) / 100;

function empty(days: number, dayStarts: number[]): OverviewReport {
  return {
    days,
    byDay: dayStarts.map((at) => ({
      day: at,
      p50Ms: null,
      p95Ms: null,
      jobs: 0,
      spend: 0,
      covered: 0,
    })),
    jobTime: { p50Ms: null, p95Ms: null },
    spend: { total: 0, covered: 0, previous: null },
    runners: [],
    repositories: [],
    otherRepositories: null,
    signals: [],
    signalCount: 0,
  };
}
