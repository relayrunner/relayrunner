// Runs, jobs and steps for the dev preview (lib/sample/answers.ts), like GET /api/runs and
// /api/runs/jobs.
import {
  parseRunFilters,
  runAgent,
  type RunFilterOptions,
  runMatches,
  tallyRunFilters,
} from "@relayrunner/api-types";
import { relayInputs } from "@relayrunner/runner-order";
import type { RouteWalk } from "../route-walk";
import { SAMPLE_FAILED_JOB } from "./evaluations";
import { sampleEnvironment } from "./job-times.ts";
import { RUNNERS } from "./ledger.ts";
import { ADA, GRACE } from "./people";
import type { Environment, TypicalTime } from "../job-times";
import type {
  HistoryJob,
  JobFailure,
  JobStep,
  JobsReport,
  Run,
  RunHeader,
  RunJob,
  RunJobs,
  RunsReport,
} from "../runs.ts";

/** A made-up commit sha for sample data, the same for the same number. */
export const sampleSha = (n: number) =>
  `${((n * 2_654_435_761) >>> 0).toString(16).padStart(8, "0")}${"0".repeat(32)}`;
/** Who started sample run `n`. */
export const sampleActor = (n: number) => (n % 3 === 0 ? GRACE.login : ADA.login);

// The job in run 14 GitHub had no runner for.
const SAMPLE_NO_RUNNER_JOB = 142;

/** An example failure for a sample job. */
export function sampleJobFailure(jobId?: number): JobFailure {
  // The provider refusing a job in its own setup (sample evaluations' `:refused-<n>`).
  if (jobId === SAMPLE_FAILED_JOB + 1)
    return {
      id: jobId,
      name: "unit tests",
      conclusion: "failure",
      runner: "boat",
      failedStep: "2. Set up runner",
      runnerFailed: false,
      annotations: [
        "CI on Boat VMs needs the $20/month plan or higher. Start it at https://boat.dev/dashboard (or `boat billing`), then re-run the job.",
        "Process completed with exit code 1.",
      ],
      log: [
        "Complete job name: unit tests",
        "A job started hook has been configured by the self-hosted runner administrator",
        "##[group]Run '/home/runner/actions-runner/boat-job-started.sh'",
        "shell: /usr/bin/bash --noprofile --norc -e -o pipefail {0}",
        "##[endgroup]",
        "##[error]CI on Boat VMs needs the $20/month plan or higher. Start it at https://boat.dev/dashboard (or `boat billing`), then re-run the job.",
        "##[error]Process completed with exit code 1.",
      ],
      cause: { kind: "config", confidence: 0.9, passesOnRerun: 0.05, rerun: "fails" },
      noRunner: null,
    };
  if (jobId === SAMPLE_NO_RUNNER_JOB)
    return {
      id: jobId,
      name: "build",
      conclusion: "cancelled",
      runner: "macos-latest",
      failedStep: null,
      runnerFailed: false,
      annotations: [
        "The job was not acquired by Runner of type hosted even after multiple attempts",
        "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
      ],
      log: [],
      cause: null,
      noRunner: { waitedMs: 15 * MIN, capacity: true, platform: "macOS", elsewherePercent: 20 },
    };
  return {
    id: jobId ?? SAMPLE_FAILED_JOB,
    name: "check",
    conclusion: "failure",
    runner: "ubuntu-latest",
    failedStep: "6. Run pnpm check",
    runnerFailed: false,
    annotations: [],
    log: [
      "##[group]Run pnpm check",
      "pnpm check",
      "##[endgroup]",
      "> app@ check /home/runner/work/app/app",
      "> pnpm lint && pnpm typecheck",
      "",
      "src/routes/runs.ts(49,7): error TS18047: 'user' is possibly 'null'.",
      " ELIFECYCLE  Command failed with exit code 2.",
      "##[error]Process completed with exit code 2.",
    ],
    cause: { kind: "lint", confidence: 0.92, passesOnRerun: 0.04, rerun: "fails" },
    noRunner: null,
  };
}

const now = Date.now();

const MIN = 60_000;

// `agents` as workflow_run.agent stores them: the agents a commit names.
const SAMPLE_PRS = [
  {
    branch: "fix-flaky-cache",
    pullRequest: 214,
    title: "Fix the flaky cache test",
    agents: "claude",
  },
  { branch: "main", pullRequest: null, title: "Bump the Node version", agents: null },
  {
    branch: "faster-builds",
    pullRequest: 211,
    title: "Build packages in parallel",
    agents: "claude,codex",
  },
  {
    branch: "claude/order-filters",
    pullRequest: 216,
    title: "Add filters to the orders page",
    agents: null,
  },
];

/** A made-up branch and pull request for sample run `n`. */
const sampleBranch = (n: number) => SAMPLE_PRS[n % SAMPLE_PRS.length]!;

/** Sample run `n`'s commit, who started it, and its branch and pull request. */
export function sampleRunInfo(n: number) {
  const { agents, ...branch } = sampleBranch(n);
  return {
    sha: sampleSha(n),
    actor: sampleActor(n),
    agent: runAgent(agents, branch.branch),
    defaultBranch: "main",
    ...branch,
  };
}

function sampleRun(run: Partial<Run> & Pick<Run, "runId">): Run {
  const sample: Omit<Run, "jobMs"> = {
    repositoryId: 1,
    repository: "acme/app",
    runAttempt: 1,
    workflow: "CI",
    title: null,
    event: "push",
    actor: sampleActor(run.runId),
    sha: sampleSha(run.runId),
    branch: "main",
    defaultBranch: "main",
    pullRequest: null,
    url: "https://github.com",
    status: "completed",
    conclusion: "success",
    startedAt: now - 12 * MIN,
    updatedAt: now - 9 * MIN,
    wallMs: 161_000,
    environments: [BOX, LINUX],
    routed: true,
    usualMs: 170_000,
    supersededBy: null,
    ...run,
    agent: run.agent ?? runAgent(null, run.branch ?? "main"),
  };
  // Jobs run side by side, so a run's CI time is usually a few times its wall time.
  return { ...sample, jobMs: run.jobMs ?? Math.round((sample.wallMs ?? 0) * 2.5) };
}

const LINUX = RUNNERS.github2.key;
const BOX = RUNNERS.ciBox.key;
const MAC = RUNNERS.adaMbp.key;
const GITHUB_MAC = RUNNERS.githubMac.key;
const SAMPLE_ENVIRONMENTS: Environment[] = [
  RUNNERS.github2,
  RUNNERS.ciBox,
  RUNNERS.adaMbp,
  RUNNERS.githubMac,
].map(sampleEnvironment);

/** Example runs for `VITE_AUTH_DISABLED=true` dev builds, which have no API. */
export function sampleRuns(): RunsReport {
  return {
    days: 14,
    environments: SAMPLE_ENVIRONMENTS,
    // Newest first, as the API lists them.
    runs: [
      sampleRun({
        runId: 6,
        title: "docs: explain the order states",
        event: "pull_request",
        pullRequest: 216,
        branch: "claude/order-states",
        status: "in_progress",
        conclusion: null,
        startedAt: now - 65_000,
        updatedAt: now - 5_000,
        wallMs: null,
      }),
      sampleRun({
        runId: 5,
        title: "feat(api,web): keep a cart between visits",
        event: "pull_request",
        pullRequest: 193,
        branch: "feat/saved-carts",
      }),
      sampleRun({
        runId: 7,
        title: "feat(api,web): keep a cart between visits",
        event: "pull_request",
        pullRequest: 193,
        branch: "feat/saved-carts",
        conclusion: "cancelled",
        startedAt: now - 15 * MIN,
        updatedAt: now - 12 * MIN,
        wallMs: 74_000,
        supersededBy: { runId: 5, runAttempt: 1 },
      }),
      sampleRun({
        runId: 4,
        repositoryId: 3,
        repository: "acme/api",
        title: "fix(api): retry a payment that timed out",
        event: "pull_request",
        pullRequest: 12,
        branch: "feat/retry-payments",
        conclusion: "failure",
        startedAt: now - 25 * MIN,
        updatedAt: now - 21 * MIN,
        wallMs: 231_000,
        usualMs: 120_000,
        environments: [BOX, MAC, LINUX],
      }),
      sampleRun({
        runId: 3,
        workflow: "Release",
        title: "chore: release 1.4.0",
        routed: false,
        startedAt: now - 40 * MIN,
        updatedAt: now - 39 * MIN,
        wallMs: 52_000,
        usualMs: 61_000,
        environments: [LINUX],
      }),
      sampleRun({
        runId: 8,
        title: "docs: explain the order states",
        event: "pull_request",
        pullRequest: 216,
        branch: "claude/order-states",
        startedAt: now - 70 * MIN,
        updatedAt: now - 67 * MIN,
        wallMs: 148_000,
      }),
      sampleRun({
        runId: 9,
        title: "docs: explain the order states",
        event: "pull_request",
        pullRequest: 216,
        branch: "claude/order-states",
        conclusion: "failure",
        startedAt: now - 2 * 60 * MIN,
        updatedAt: now - 2 * 60 * MIN + 3 * MIN,
        wallMs: 190_000,
      }),
      sampleRun({
        runId: 10,
        title: "chore: release 1.4.0",
        sha: sampleSha(3),
        startedAt: now - 41 * MIN,
        updatedAt: now - 38 * MIN,
        wallMs: 158_000,
      }),
      sampleRun({
        runId: 11,
        title: "fix(web): keep the filters when switching tabs",
        startedAt: now - 3 * 60 * MIN,
        updatedAt: now - 3 * 60 * MIN + 3 * MIN,
        wallMs: 166_000,
      }),
      sampleRun({
        runId: 12,
        title: "Build packages in parallel",
        event: "pull_request",
        pullRequest: 211,
        branch: "faster-builds",
        agent: runAgent("claude,codex", null),
        startedAt: now - 5 * 60 * MIN,
        updatedAt: now - 5 * 60 * MIN + 2 * MIN,
        wallMs: 118_000,
        usualMs: 170_000,
      }),
      sampleRun({
        runId: 13,
        title: "Build packages in parallel",
        event: "pull_request",
        pullRequest: 211,
        branch: "faster-builds",
        agent: runAgent("claude", null),
        startedAt: now - 6 * 60 * MIN,
        updatedAt: now - 6 * 60 * MIN + 3 * MIN,
        wallMs: 171_000,
      }),
      sampleRun({
        runId: 14,
        repositoryId: 4,
        repository: "acme/ios",
        title: "fix: keep the map still while it loads",
        event: "pull_request",
        pullRequest: 88,
        branch: "steady-map",
        conclusion: "cancelled",
        routed: false,
        startedAt: now - 4 * 60 * MIN,
        updatedAt: now - 4 * 60 * MIN + 15 * MIN,
        wallMs: 15 * MIN,
        jobMs: 23_000,
        usualMs: null,
        environments: [LINUX, GITHUB_MAC],
      }),
      sampleRun({
        runId: 2,
        workflow: "Nightly",
        title: null,
        event: "schedule",
        actor: null,
        conclusion: "timed_out",
        routed: false,
        startedAt: now - 9 * 60 * MIN,
        updatedAt: now - 9 * 60 * MIN + 15 * MIN,
        wallMs: 15 * MIN + 12_000,
        usualMs: null,
        environments: [LINUX],
      }),
    ].sort((a, b) => b.updatedAt - a.updatedAt),
    truncated: false,
  };
}

// A sample run's pick: the machine was busy, so GitHub-hosted took it.
const SAMPLE_WALK: RouteWalk = {
  step: "github",
  skipped: [
    {
      key: "machine",
      reason: "machine_full",
      full: [{ machine: RUNNERS.ciBox.label, running: 16, slots: 16 }],
    },
  ],
  notInOrder: [],
  ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
};

// Usual times for the sample runs' jobs, by name.
const SAMPLE_TYPICAL: Record<string, TypicalTime> = {
  lint: { medianMs: 22_000, p90Ms: 26_000, samples: 50 },
  test: { medianMs: 140_000, p90Ms: 170_000, samples: 44 },
  typecheck: { medianMs: 39_000, p90Ms: 45_000, samples: 31 },
};

/** Example jobs for a sample run: one from sampleRuns, or one the sample job list names. */
export function sampleRunJobs(run: Pick<Run, "runId">): RunJobs {
  const listed = sampleRuns().runs.find((each) => each.runId === run.runId);
  const header: RunHeader = {
    repository: "acme/app",
    workflow: "CI",
    title: null,
    event: "push",
    actor: sampleActor(run.runId),
    sha: sampleSha(run.runId),
    branch: "main",
    pullRequest: null,
    url: "https://github.com",
    status: "completed",
    conclusion: "success",
    ...listed,
    agent: listed?.agent ?? null,
  };
  if (!listed) {
    const jobs = sampleJobs(14).jobs.filter((job) => job.runId === run.runId);
    return {
      run: jobs[0]
        ? { ...header, repository: jobs[0].repository, workflow: jobs[0].workflow }
        : null,
      environments: SAMPLE_ENVIRONMENTS,
      jobs: jobs.reverse().map((job) => ({ ...job, status: "completed", typical: null })),
      walk: null,
    };
  }
  const start = listed.startedAt ?? now;
  const job = (
    id: number,
    name: string,
    environment: string,
    waitS: number,
    runS: number,
    conclusion = "success",
  ): RunJob => ({
    id,
    name,
    environment,
    status: "completed",
    conclusion,
    queuedAt: start,
    startedAt: start + waitS * 1000,
    completedAt: start + (waitS + runS) * 1000,
    typical: SAMPLE_TYPICAL[name] ?? null,
  });
  if (run.runId === 6)
    return {
      run: header,
      walk: SAMPLE_WALK,
      environments: SAMPLE_ENVIRONMENTS,
      jobs: [
        job(61, "lint", BOX, 2, 21),
        {
          ...job(62, "test", LINUX, 6, 0),
          status: "in_progress",
          conclusion: null,
          completedAt: null,
        },
        {
          ...job(63, "typecheck", MAC, 0, 0),
          status: "queued",
          conclusion: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    };
  return {
    run: header,
    walk: null,
    environments: SAMPLE_ENVIRONMENTS,
    jobs: {
      4: [
        job(41, "lint", BOX, 22, 24),
        job(42, "typecheck", MAC, 190, 41),
        job(43, "test", LINUX, 8, 150, "failure"),
      ],
      2: [job(21, "benchmarks", LINUX, 12, 15 * 60, "timed_out")],
      14: [
        job(141, "lint", LINUX, 7, 23),
        {
          ...job(SAMPLE_NO_RUNNER_JOB, "build", LINUX, 0, 15 * 60, "cancelled"),
          environment: null,
          startedAt: null,
        },
      ],
      7: [job(71, "lint", BOX, 20, 23), job(72, "test", LINUX, 7, 47, "cancelled")],
    }[run.runId] ?? [job(51, "lint", BOX, 20, 23), job(52, "test", LINUX, 7, 131)],
  };
}

/** Example job list for `VITE_AUTH_DISABLED=true` dev builds. */
export function sampleJobs(days: number): JobsReport {
  const names = ["lint", "typecheck", "test", "build"];
  const environments = [BOX, MAC, LINUX, LINUX];
  const jobs = Array.from({ length: 36 }, (_, index): HistoryJob => {
    const completedAt = now - index * 37 * MIN;
    const runMs = (20 + ((index * 53) % 170)) * 1000;
    const startedAt = completedAt - runMs;
    const runId = 500 - Math.floor(index / 4);
    return {
      id: 1000 - index,
      runId,
      ...sampleRunInfo(runId),
      runAttempt: 1,
      ...(index % 9 === 4
        ? { repositoryId: 3, repository: "acme/api" }
        : { repositoryId: 1, repository: "acme/app" }),
      workflow: index % 7 === 3 ? "Release" : "CI",
      name: names[index % 4]!,
      environment: environments[index % 4]!,
      conclusion: index % 11 === 5 ? "failure" : index % 13 === 7 ? "cancelled" : "success",
      queuedAt: startedAt - ((index * 17) % 90) * 1000,
      startedAt,
      completedAt,
      // The Mac's jobs report what they used.
      ...(index % 4 === 1 && {
        usage: {
          cpuP95: 0.25 + ((index * 29) % 70) / 100,
          cpuPeak: Math.min(0.4 + ((index * 29) % 70) / 100, 1),
          memoryP95Mb: 900 + ((index * 337) % 2600),
          memoryPeakMb: 1100 + ((index * 337) % 2600),
          cpus: 4,
          memoryMb: 8192,
          samples: Math.round(runMs / 5000),
        },
      }),
    };
  });
  return { days, environments: SAMPLE_ENVIRONMENTS, jobs, truncated: false };
}

/** Example steps for a sample job, spread over its run time. */
export function sampleJobSteps(job: Pick<RunJob, "startedAt" | "completedAt" | "conclusion">) {
  const names = [
    "Set up job",
    "Run actions/checkout@v6",
    "Run pnpm/action-setup@v6",
    "Run actions/setup-node@v6",
    "Run pnpm install --frozen-lockfile",
    "Run pnpm check",
    "Post Run actions/checkout@v6",
    "Complete job",
  ];
  const shares = [0.04, 0.06, 0.05, 0.1, 0.25, 0.48, 0.01, 0.01];
  const start = job.startedAt ?? now;
  const end = job.completedAt ?? now;
  // A running job is on its checks, with the steps after them still to come.
  const current = job.completedAt === null ? names.indexOf("Run pnpm check") : names.length;
  let at = start;
  return names.map((name, index): JobStep => {
    const number = index + 1;
    if (index > current)
      return {
        number,
        name,
        status: "pending",
        conclusion: null,
        startedAt: null,
        completedAt: null,
      };
    const from = at;
    const live = index === current;
    at = index === names.length - 1 ? end : from + (end - start) * shares[index]!;
    const failed = job.conclusion === "failure" && name === "Run pnpm check";
    return {
      number,
      name,
      status: live ? "in_progress" : "completed",
      conclusion: live ? null : failed ? "failure" : "success",
      startedAt: from,
      completedAt: live ? null : at,
    };
  });
}

/** Whether a sample run or job matches the run filters in a query, as the API would. */
export function sampleMatches(
  item: Pick<Run, "workflow" | "actor" | "branch" | "agent" | "pullRequest"> & {
    event?: string | null;
  },
  q: URLSearchParams,
) {
  return runMatches(parseRunFilters(Object.fromEntries(q)), sampleFilterable(item));
}

const sampleFilterable = (
  item: Pick<Run, "workflow" | "actor" | "branch" | "agent" | "pullRequest"> & {
    event?: string | null;
  },
) => ({
  workflow: item.workflow,
  person: item.actor,
  branch: item.branch,
  // Sample jobs don't say what triggered their run.
  event: item.event ?? (item.pullRequest ? "pull_request" : "push"),
  agent: item.agent,
});

/** What each run filter can be set to over the sample runs, like GET /api/runs/filters. */
export const sampleFilterOptions = (): RunFilterOptions =>
  tallyRunFilters(sampleRuns().runs.map(sampleFilterable));
