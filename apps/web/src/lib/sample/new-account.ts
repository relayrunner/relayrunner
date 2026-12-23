// A new workspace's Overview for the dev preview, at a few stages after it installs the GitHub App,
// so the page can be judged before a team has routed much. Open /overview?stage=<stage> to pick one
// (the choice sticks for the tab); ?stage=mature goes back to the month-of-routing sample.
//
// It answers as a plain GET /api/overview would over what the API stores for such a workspace:
//
// - The run history import (apps/api/src/ingest/run-history.ts) reads 14 days of runs, but job
//   details only for each workflow's latest 20 passing runs on its default branch. Those days have
//   few jobs, none failed, and the busy workflows only show in the last day or two.
// - From install day on, webhooks record every job, all on GitHub-hosted runners until routing
//   starts.
import type {
  OverviewBucket,
  OverviewJob,
  OverviewReport,
  OverviewSkipReason,
  OverviewTotals,
  SignalsReport,
} from "@relayrunner/api-types";
import type { RunnerPlatform } from "@relayrunner/providers";
import { DAY_MS } from "@/lib/job-times";
import { githubPerMinute } from "./overview";
import { linuxPrice, seededRandom } from "./shared";

const STAGES = {
  /** Installed a minute ago: the import is still reading GitHub. */
  importing: { installedDaysAgo: 0, routedDaysAgo: null, signals: 0 },
  /** Installed yesterday. */
  "day-1": { installedDaysAgo: 1, routedDaysAgo: null, signals: 0 },
  /** Installed 12 days ago and hasn't routed anything yet. */
  "week-2": { installedDaysAgo: 12, routedDaysAgo: null, signals: 2 },
  /** Installed 3 weeks ago, routing Linux jobs for the last 6 days. */
  routing: { installedDaysAgo: 21, routedDaysAgo: 6, signals: 3 },
} as const;

type Stage = keyof typeof STAGES;
const KEY = "sample-stage";

/** The stage the dev preview shows, from ?stage= or the tab's last pick; null for the full sample. */
export function sampleStage(): Stage | null {
  if (typeof window === "undefined") return null;
  const asked = new URLSearchParams(window.location.search).get("stage");
  if (asked) {
    if (asked in STAGES) sessionStorage.setItem(KEY, asked);
    else sessionStorage.removeItem(KEY);
  }
  const stage = sessionStorage.getItem(KEY);
  return stage && stage in STAGES ? (stage as Stage) : null;
}

// A small team's jobs, all on GitHub-hosted runners: repo, workflow, job, runs a weekday, mean
// seconds, system, vCPUs, share of runs on the default branch.
type Job = [string, string, string, number, number, RunnerPlatform, number, number];
const JOBS: Job[] = [
  ["acme/web", "CI", "lint", 46, 62, "linux", 2, 0.24],
  ["acme/web", "CI", "test", 46, 318, "linux", 2, 0.24],
  ["acme/web", "CI", "build", 46, 236, "linux", 2, 0.24],
  ["acme/web", "CI", "e2e", 46, 584, "linux", 4, 0.24],
  ["acme/api", "CI", "lint", 24, 48, "linux", 2, 0.25],
  ["acme/api", "CI", "test", 24, 262, "linux", 2, 0.25],
  ["acme/ios", "CI", "test-ios", 12, 545, "macos", 3, 0.3],
  ["acme/ios", "CI", "build-simulator", 12, 214, "macos", 3, 0.3],
  ["acme/web", "Nightly", "e2e-full", 1, 1820, "linux", 4, 1],
  ["acme/ios", "Release", "archive", 0.4, 1120, "macos", 3, 1],
  ["acme/windows-agent", "CI", "build", 8, 410, "windows", 2, 0.3],
];
const IMPORT_DAYS = 14;
const BASELINE_RUNS = 20;
const FAIL_SHARE = 0.042;

// Where a routed Linux job goes: most to the team's own machines, some to Blacksmith at half
// GitHub's price for the same size.
const ROUTED = { machine: 0.7, blacksmith: 0.2 };

interface Entry {
  key: string;
  provider: string;
  system: RunnerPlatform;
  jobs: number;
  failed: number;
  meanSec: number;
  waitSec: number;
  minutes: number;
  cost: number;
  github: number | null;
}

const cents = (usd: number) => Math.round(usd * 100) / 100;
const sum = <T>(rows: T[], value: (row: T) => number) =>
  rows.reduce((total, row) => total + value(row), 0);

/** The value `share` of the way through `rows`, each counted `weight` times. */
function percentile<T>(
  rows: T[],
  weight: (r: T) => number,
  value: (r: T) => number,
  share: number,
) {
  const sorted = rows.filter((r) => weight(r) > 0).toSorted((a, b) => value(a) - value(b));
  const total = sum(sorted, weight);
  if (total === 0) return null;
  let seen = 0;
  for (const row of sorted) {
    seen += weight(row);
    if (seen >= total * share) return value(row);
  }
  return value(sorted.at(-1)!);
}

function totalsOf(entries: Entry[]): OverviewTotals {
  const passed = (e: Entry) => e.jobs - e.failed;
  const compared = entries.filter((e) => e.github !== null);
  return {
    jobs: Math.round(sum(entries, (e) => e.jobs)),
    failed: Math.round(sum(entries, (e) => e.failed)),
    runP50Ms: ms(percentile(entries, passed, (e) => e.meanSec, 0.5)),
    runP90Ms: ms(percentile(entries, passed, (e) => e.meanSec * 1.35, 0.9)),
    waitP50Ms: ms(
      percentile(
        entries,
        (e) => e.jobs,
        (e) => e.waitSec,
        0.5,
      ),
    ),
    waitP90Ms: ms(
      percentile(
        entries,
        (e) => e.jobs,
        (e) => e.waitSec * 4.5,
        0.9,
      ),
    ),
    minutes: Math.round(sum(entries, (e) => e.minutes)),
    cost: cents(sum(entries, (e) => e.cost)),
    includedCost: 0,
    comparedCost: compared.length ? cents(sum(compared, (e) => e.cost)) : null,
    githubCost: compared.length ? cents(sum(compared, (e) => e.github!)) : null,
    githubIncludedCost: compared.length ? 0 : null,
  };
}
/** `rows` in groups by `key`, in the order each key first shows up. */
function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return [...groups];
}

const ms = (sec: number | null) => (sec === null ? null : Math.round(sec * 1000));

/** The workspace's jobs on one UTC day, as the API has them for `stage` at `now`. */
function dayEntries(stage: Stage, day: number, now: number): Entry[] {
  const { installedDaysAgo, routedDaysAgo } = STAGES[stage];
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const installDay = today - installedDaysAgo * DAY_MS;
  if (day > today || day < installDay - IMPORT_DAYS * DAY_MS) return [];
  // The import is still running: nothing stored yet.
  if (stage === "importing") return [];
  const imported = day < installDay;
  const routing = routedDaysAgo !== null && day >= today - routedDaysAgo * DAY_MS;
  const random = seededRandom(Math.floor(day / DAY_MS));
  const weekday = new Date(day).getUTCDay();
  const busy = (weekday === 0 || weekday === 6 ? 0.18 : 1) * (0.85 + random() * 0.3);
  // Today is only part done.
  const elapsed = day === today ? (now - today) / DAY_MS : 1;

  return JOBS.flatMap(([repo, workflow, job, perDay, meanSec, system, vcpus, mainShare]) => {
    let runs = perDay * busy * elapsed;
    let failed = runs * FAIL_SHARE;
    if (imported) {
      // Only the latest BASELINE_RUNS passing runs on the default branch have their jobs.
      const mainPerDay = perDay * mainShare * 0.78;
      const covered = BASELINE_RUNS / Math.max(mainPerDay, 0.01);
      const back = (installDay - day) / DAY_MS;
      if (back > covered) return [];
      runs = perDay * mainShare * busy * (1 - FAIL_SHARE);
      failed = 0;
    }
    if (runs < 0.05) return [];
    const githubRate = githubPerMinute(system, vcpus, day)!;
    const key = `${repo}\u0000${workflow}\u0000${job}`;
    const billed = Math.ceil(meanSec / 60);
    const on = (provider: string, share: number, perMinute: number, waitSec: number): Entry => ({
      key,
      provider,
      system,
      jobs: runs * share,
      failed: failed * share,
      // Faster on its own machine only: the providers are real, and these times are made up.
      meanSec: provider === "machine" ? meanSec * 0.72 : meanSec,
      waitSec,
      minutes: runs * share * billed,
      cost: runs * share * billed * perMinute,
      github: provider === "machine" ? null : runs * share * billed * githubRate,
    });
    const githubWait = system === "macos" ? 34 : 9;
    if (!routing || system !== "linux") return [on("github", 1, githubRate, githubWait)];
    const rest = 1 - ROUTED.machine - ROUTED.blacksmith;
    return [
      on("machine", ROUTED.machine, 0, 4),
      on("blacksmith", ROUTED.blacksmith, linuxPrice("blacksmith", vcpus) ?? 0, githubWait),
      on("github", rest, githubRate, githubWait),
    ];
  });
}

function entriesBetween(stage: Stage, from: number, to: number, now: number) {
  const days: Entry[][] = [];
  for (let day = Math.floor(from / DAY_MS) * DAY_MS; day < to; day += DAY_MS)
    days.push(dayEntries(stage, day, now));
  return days;
}

export function sampleNewOverview(
  stage: Stage,
  { from, to }: { from: number; to: number },
  now = Date.now(),
): OverviewReport {
  const days = Math.max(1, Math.round((to - from) / DAY_MS));
  const bucketMs = days > 31 ? 7 * DAY_MS : DAY_MS;
  const perDay = entriesBetween(stage, from, to, now);
  const first = Math.floor(from / DAY_MS) * DAY_MS;
  const per = bucketMs / DAY_MS;
  const buckets: OverviewBucket[] = [];
  for (let i = 0; i < perDay.length; i += per)
    buckets.push({ start: first + i * DAY_MS, ...totalsOf(perDay.slice(i, i + per).flat()) });

  const all = perDay.flat();
  const prior = entriesBetween(stage, from - (to - from), from, now).flat();

  const systems = new Map<RunnerPlatform, OverviewReport["comparison"]["systems"][number]>();
  const skipped = new Map<OverviewSkipReason, OverviewReport["comparison"]["skipped"][number]>();
  for (const e of all) {
    if (e.github === null) {
      const row = skipped.get("machine") ?? { reason: "machine" as const, jobs: 0, cost: 0 };
      skipped.set("machine", { ...row, jobs: row.jobs + e.jobs, cost: row.cost + e.cost });
      continue;
    }
    const row = systems.get(e.system) ?? { system: e.system, jobs: 0, cost: 0, githubCost: 0 };
    systems.set(e.system, {
      system: e.system,
      jobs: row.jobs + e.jobs,
      cost: row.cost + e.cost,
      githubCost: row.githubCost + e.github,
    });
  }
  const round = <T extends { jobs: number; cost: number }>(row: T) => ({
    ...row,
    jobs: Math.round(row.jobs),
    cost: cents(row.cost),
  });

  const providers = groupBy(all, (e) => e.provider)
    .map(([provider, rows]) => ({
      provider,
      jobs: Math.round(sum(rows, (e) => e.jobs)),
      minutes: Math.round(sum(rows, (e) => e.minutes)),
      cost: cents(sum(rows, (e) => e.cost)),
      includedCost: 0,
    }))
    .filter((p) => p.jobs > 0)
    .toSorted((a, b) => b.jobs - a.jobs);

  const jobs: OverviewJob[] = groupBy(all, (e) => e.key)
    .map(([key, rows]) => {
      const [repository, workflow, job] = key.split("\u0000") as [string, string, string];
      const runs = sum(rows, (e) => e.jobs);
      return {
        repository,
        workflow,
        job,
        runs: Math.max(1, Math.round(runs)),
        avgMs: Math.round((sum(rows, (e) => e.jobs * e.meanSec) / runs) * 1000),
        cost: cents(sum(rows, (e) => e.cost)),
      };
    })
    .toSorted((a, b) => b.cost - a.cost)
    .slice(0, 5);

  return {
    days,
    bucketMs,
    totals: totalsOf(all),
    // A plain API compares with whatever it stored for the stretch before, imported days included.
    prior: prior.length ? totalsOf(prior) : null,
    buckets,
    comparison: {
      systems: [...systems.values()]
        .map((s) => ({ ...round(s), githubCost: cents(s.githubCost) }))
        .toSorted((a, b) => b.githubCost - a.githubCost),
      skipped: [...skipped.values()].map(round),
    },
    providers,
    included: [],
    jobs,
  };
}

/** The full sample's signals cut down to what a new workspace would have turned up. */
export function sampleNewSignals(stage: Stage, report: SignalsReport): SignalsReport {
  const keep = STAGES[stage].signals;
  const scale = keep === 0 ? 0 : 0.3;
  return {
    ...report,
    totals: {
      jobs: Math.round(report.totals.jobs * scale),
      minutes: Math.round(report.totals.minutes * scale),
      cost: report.totals.cost * scale,
    },
    signals: report.signals.slice(0, keep).map((s) => ({
      ...s,
      count: Math.max(1, Math.round(s.count * scale)),
      minutes: Math.round(s.minutes * scale),
      cost: s.cost * scale,
      rows: s.rows.map((r) => ({
        ...r,
        count: Math.max(1, Math.round(r.count * scale)),
        minutes: Math.round(r.minutes * scale),
        cost: r.cost * scale,
      })),
    })),
  };
}
