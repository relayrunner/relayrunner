// Signals and their runs for the dev preview (lib/sample/answers.ts), like GET /api/signals and
// /api/signals/runs.
import {
  groupLanes,
  type Lane,
  RUNNERS,
  sampleLanes,
  sum,
  tally,
  workflowOf,
  workflowRuns,
} from "./ledger.ts";
import { ADA, GRACE, LIN } from "./people.ts";
import { sampleActor, sampleSha } from "./runs.ts";
import {
  type Breakdown,
  type BreakdownBy,
  FILTERED_MAX_DAYS,
  SIGNAL_COPY,
  type Signal,
  type SignalFilter,
  type SignalId,
  type SignalRow,
  type SignalRowRef,
  type SignalRun,
  type SignalRunsReport,
  type SignalTrend,
  type SignalsReport,
  isFiltered,
} from "../signals.ts";

// For local development without an API (auth disabled).
const WORKFLOWS = new Set(["CI"]);

// The runners among the rows' subjects.
const SAMPLE_RUNNERS = new Map([RUNNERS.github2, RUNNERS.githubMac].map((r) => [r.label, r.key]));

export function sampleSignals(days: number, filter: SignalFilter = {}): SignalsReport {
  const filtered = isFiltered(filter);
  if (filtered) days = Math.min(days, FILTERED_MAX_DAYS);
  // A filtered sample is about a third of everything.
  const share = filtered ? 0.35 : 1;
  const scale = (days / 30) * share;
  const lanes = sampleLanes(days);
  const all = tally(lanes);
  const row = (
    repository: string,
    subject: string,
    count: number,
    minutes: number,
    cost: number,
  ) => ({
    repository,
    subject,
    // Workflow rows link to their file; job rows don't, and runner rows open its panel.
    workflowPath: WORKFLOWS.has(subject) ? ".github/workflows/ci.yml" : null,
    runnerKey: SAMPLE_RUNNERS.get(subject) ?? null,
    labels: SAMPLE_RUNNERS.has(subject) ? subject.split(", ") : null,
    runnerName: null,
    count: Math.round(count * scale),
    minutes: Math.round(minutes * scale),
    cost: cost * scale,
  });
  const signal = (id: SignalId, rows: SignalRow[]): Signal => ({
    id,
    area: SIGNAL_COPY[id].area,
    count: sum(rows, (r) => r.count),
    minutes: sum(rows, (r) => r.minutes),
    cost: sum(rows, (r) => r.cost),
    rows,
  });
  return {
    days,
    totals: {
      jobs: Math.round(all.runs * share),
      minutes: Math.round(all.minutes * share),
      cost: all.cost * share,
    },
    signals: [
      signal("queue-waits", [
        row("acme/app", "ubuntu-latest", 121, 402, 0),
        row("acme/ios", "macOS", 48, 291, 0),
        // Routed to the runner added from GitHub, by the label RelayRunner put on it.
        {
          ...row("acme/api", "rr-runner-3f9a2c1e", 21, 89, 0),
          runnerKey: RUNNERS.build01.key,
          runnerName: RUNNERS.build01.label,
        },
      ]),
      signal("slowest-job", [row("acme/app", "CI › test", 410, 620, 0)]),
      signal("serial-setup", [row("acme/app", "CI › test", 310, 290, 2.2)]),
      signal("flaky-jobs", [
        row("acme/app", "E2E › e2e", 18, 126, 4),
        row("acme/api", "CI › integration", 12, 36, 0.3),
      ]),
      signal("no-concurrency", [
        row("acme/app", "CI", 143, 1116, 9.4),
        row("acme/api", "CI", 38, 240, 2.1),
      ]),
      signal("short-jobs", [
        row("acme/app", "CI › lint", 1130, 690, 0.9),
        row("acme/api", "CI › lint", 740, 480, 0.4),
      ]),
      signal("same-commit", [row("acme/app", "CI", 96, 749, 6.3)]),
      signal("docs-changes", [row("acme/app", "CI", 38, 296, 2.5)]),
    ],
    breakdown: sampleBreakdown(lanes, share),
    ...(filtered && { trend: sampleTrend(days, all.minutes * share) }),
  };
}

function sampleTrend(days: number, minutes: number): SignalTrend {
  const perDay = minutes / days;
  const wave = (day: number, lift: number) =>
    Math.max(
      0,
      Math.round(perDay * lift * (1 + 0.35 * Math.sin(day * 0.9) - (day % 7 > 4 ? 0.6 : 0))),
    );
  return {
    minutes: Array.from({ length: days }, (_, day) => wave(day, 1)),
    previous: Array.from({ length: days }, (_, day) => wave(day + 3, 0.82)),
  };
}

export function sampleSignalRuns(row: SignalRowRef, days: number): SignalRunsReport {
  const titles = [
    "Fix flaky checkout test",
    "Add search filters",
    "Bump vite to 8.1",
    "Docs: API keys",
  ];
  const runs = Array.from({ length: 8 }, (_, n): SignalRun => ({
    repositoryId: 1,
    repository: row.repository,
    runId: 9_000 - n,
    runAttempt: 1,
    jobId: row.subject.includes("›") ? 90_000 - n : null,
    workflow: row.subject.split(" › ")[0] ?? null,
    title: titles[n % titles.length]!,
    event: n % 3 === 0 ? "push" : "pull_request",
    branch: n % 3 === 0 ? "main" : `feature-${n}`,
    sha: sampleSha(n),
    actor: sampleActor(n),
    conclusion: row.signal === "flaky-jobs" || n % 4 === 1 ? "failure" : "success",
    startedAt: Date.now() - (n * 7 + 1) * 3_600_000,
    runMs: (4 + ((n * 5) % 11)) * 60_000 + n * 7_000,
    cost: 0.1 * (n + 1),
  }));
  return { days: Math.min(days, FILTERED_MAX_DAYS), runs, total: 34 };
}

// Who and what the sample's CI minutes go to, as shares of them. A pull request's changed folders
// overlap; the rest add up to all of them, with what's left under "other".
const SHARES = {
  person: [
    [ADA.login, 0.38],
    [GRACE.login, 0.27],
    [LIN.login, 0.16],
    ["dependabot[bot]", 0.12],
  ],
  branch: [
    ["main", 0.34],
    ["dependabot/npm_and_yarn/vite-8.1.0", 0.12],
    ["ada/checkout-v2", 0.11],
    ["grace/search", 0.07],
  ],
  trigger: [
    ["pull_request", 0.55],
    ["push", 0.33],
    ["schedule", 0.06],
    ["workflow_dispatch", 0.04],
    ["rerun", 0.02],
  ],
  path: [
    ["apps/web", 0.24, "acme/app"],
    ["packages/ui", 0.13, "acme/app"],
    ["src", 0.12, "acme/api"],
    ["docs", 0.05, "acme/app"],
    ["/", 0.03, "acme/api"],
  ],
} satisfies Record<string, [name: string, share: number, repository?: string][]>;

/** Breakdown views that add up to `share` of what `lanes` do. */
function sampleBreakdown(lanes: Lane[], share: number): Record<BreakdownBy, Breakdown> {
  const runsOf = (rows: Lane[]) =>
    sum(groupLanes(rows, workflowOf), ([, each]) => workflowRuns(each));
  const sums = (rows: Lane[], part = 1) => {
    const { minutes, cost } = tally(rows);
    return {
      runs: Math.round(runsOf(rows) * share * part),
      minutes: Math.round(minutes * share * part),
      cost: cost * share * part,
    };
  };
  const byMinutes = (a: { minutes: number }, b: { minutes: number }) => b.minutes - a.minutes;
  const shared = (rows: [name: string, share: number, repository?: string][]): Breakdown => {
    const left = 1 - sum(rows, ([, part]) => part);
    return {
      rows: rows.map(([name, part, repository = null]) => ({
        name,
        repository,
        workflowPath: null,
        ...sums(lanes, part),
      })),
      other: left > 0.001 && !rows[0]![2] ? sums(lanes, left) : null,
    };
  };
  return {
    person: shared(SHARES.person),
    branch: shared(SHARES.branch),
    trigger: shared(SHARES.trigger),
    path: shared(SHARES.path),
    repository: {
      rows: groupLanes(lanes, (lane) => lane.repository)
        .map(([name, rows]) => ({ name, repository: null, workflowPath: null, ...sums(rows) }))
        .toSorted(byMinutes),
      other: null,
    },
    workflow: {
      rows: groupLanes(lanes, workflowOf)
        .map(([, rows]) => {
          const { repository, workflow } = rows[0]!;
          return {
            name: workflow,
            repository,
            workflowPath: `.github/workflows/${workflow.toLowerCase()}.yml`,
            ...sums(rows),
          };
        })
        .toSorted(byMinutes),
      other: null,
    },
  };
}
