// Usage and free-check savings for the dev preview (lib/sample/answers.ts).
import {
  daysThisMonth,
  groupLanes,
  isRouted,
  type Lane,
  laneLengths,
  PUBLIC_REPO,
  RUNNERS,
  sampleLanes,
  sum,
  tally,
} from "./ledger";
import { sampleParam } from "./param";
import { JOINED } from "./people";
import { DAY_MS } from "@/lib/job-times";
import type { FreeCheckSavings, PlanUsage, UsageReport, UsageRow } from "@/lib/usage";

// The upper end, in seconds, of each bar in "How long jobs ran".
const LENGTHS = [10, 30, 60, 120, 300, 600, 1800, null];

// The share of a lane's runs that take from `over` up to `under` seconds.
function shareWithin(lane: Lane, over: number, under: number | null) {
  const lengths = laneLengths(lane);
  return lengths.filter((s) => s >= over && s < (under ?? Infinity)).length / lengths.length;
}

/** Example usage over `days`: the sample's jobs (ledger.ts) by runner, repo and length. */
export function sampleUsageReport(days: number): UsageReport {
  const lanes = sampleLanes(days);
  const short = (lane: Lane) => Math.round(lane.runs * shareWithin(lane, 0, 60));
  const counters = (rows: Lane[]): UsageReport["totals"] => {
    const { runs, runSeconds, minutes, cost } = tally(rows);
    const perMinute = (lane: Lane) => (lane.minutes ? lane.cost / lane.minutes : 0);
    return {
      jobs: runs,
      shortJobs: sum(rows, short),
      runSeconds: Math.round(runSeconds),
      billedMinutes: minutes,
      shortBilledMinutes: sum(rows, short),
      cost,
      shortCost: sum(rows, (lane) => short(lane) * perMinute(lane)),
      roundingCost: sum(rows, (lane) =>
        Math.max(0, lane.cost - (lane.runSeconds / 60) * perMinute(lane)),
      ),
    };
  };
  const byRunner = groupLanes(lanes, (lane) => lane.runner.key).map(([key, rows]): UsageRow => {
    const { label, provider, vcpus, perMinute } = rows[0]!.runner;
    return {
      key,
      label,
      perMinute,
      ...(provider !== "machine" && { size: { vcpus } }),
      ...counters(rows),
    };
  });
  const routed = tally(lanes.filter(isRouted));
  // Every job since the workspace was made, longer ago than any window a page offers.
  const daysKept = Math.round((Date.now() - JOINED.getTime()) / DAY_MS);
  const kept = tally(sampleLanes(Math.max(days, daysKept)).filter(isRouted));
  return {
    days,
    shortJobSeconds: 60,
    totals: counters(lanes),
    wholeMinutes: tally(lanes).minutes,
    byRunner,
    byRepository: groupLanes(lanes, (lane) => lane.repository)
      .map(([repository, rows]) => {
        const { jobs, shortJobs, shortCost } = counters(rows);
        return { repository, private: repository !== PUBLIC_REPO, jobs, shortJobs, shortCost };
      })
      .toSorted((a, b) => b.shortCost - a.shortCost),
    lengths: LENGTHS.map((under, i) => ({
      under,
      jobs: Math.round(
        sum(lanes, (lane) => lane.runs * shareWithin(lane, LENGTHS[i - 1] ?? 0, under)),
      ),
    })),
    routed: {
      jobs: routed.runs,
      minutes: routed.minutes,
      prior: { jobs: Math.round(routed.runs * 0.88), minutes: Math.round(routed.minutes * 0.91) },
      kept: {
        since: JOINED.getTime(),
        jobs: kept.runs,
        minutes: kept.minutes,
      },
    },
  };
}

/** Example savings from the free checks over `days`. */
export function sampleCheckSavings(days: number): FreeCheckSavings {
  const { label, perMinute } = RUNNERS.github2;
  const title = Math.round(110 * (days / 30));
  const lint = Math.round(90 * (days / 30));
  // PR title checks in both repos, lint only in acme/app.
  const docs = Math.round(title * 0.55);
  const app = title - docs + lint;
  return {
    days,
    runner: { label, perMinute },
    checks: title + lint,
    savedCost: app * perMinute,
    byCheck: [
      { check: "PR title", checks: title, savedCost: (title - docs) * perMinute },
      { check: "Lint", checks: lint, savedCost: lint * perMinute },
    ],
    byRepository: [
      { repository: "acme/app", private: true, checks: app, savedCost: app * perMinute },
      { repository: "acme/docs", private: false, checks: docs, savedCost: 0 },
    ],
  };
}

/** A free workspace partway through the month, or a paying one with `?sample=paid`. The paying one
 * renews, or ends soon with `?sample=paid-canceled`. `?sample=paid-trial` is on a trial it can
 * subscribe from. */
export function samplePlanUsage(): PlanUsage {
  const now = new Date();
  // Every routed job takes a relay, and a few take a second one when they're run again.
  const routed = (days: number) => tally(sampleLanes(days).filter(isRouted)).runs;
  const month = daysThisMonth(now);
  const free = {
    relaysPerMinute: 600,
    relaysPerDay: 10_000,
    relaysPerDaySoft: false,
    jobsPerMonth: null,
  };
  const paid = { ...free, relaysPerDay: 25_000, relaysPerDaySoft: true };
  const sample = sampleParam();
  const canceled = sample === "paid-canceled";
  const trial = sample === "paid-trial";
  const paying = canceled || sample === "paid";
  const onPaid = paying || trial;
  const inDays = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();
  const trialEnd = trial ? inDays(14) : null;
  return {
    plan: onPaid ? "paid" : "free",
    name: onPaid ? "Paid" : "Free",
    endsAt: canceled ? inDays(20) : trialEnd,
    trial,
    ownLimits: false,
    billingAccount: paying,
    limits: onPaid ? paid : free,
    upgrade: paying ? null : { name: "Paid", limits: paid, firstCharge: trialEnd },
    meter: {
      month: now.toISOString().slice(0, 7),
      relays: Math.round(routed(month) * 1.06),
      relaysToday: Math.round(routed(1) * 1.06),
      routedJobs: routed(month),
      storedJobs: tally(sampleLanes(month)).runs,
    },
  };
}
