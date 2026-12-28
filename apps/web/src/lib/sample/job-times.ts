// Job times for the dev preview (lib/sample/answers.ts), like GET /api/job-times.
import type { Environment, Stat } from "@relayrunner/api-types";
import { providerName, runnerSize } from "@relayrunner/providers";
import type { JobTimesReport } from "../job-times.ts";
import {
  groupLanes,
  hostedSeconds,
  jobOf,
  type Lane,
  lengthAt,
  REPOSITORIES,
  RUNNERS,
  type SampleRunner,
  sampleLanes,
  sum,
  tally,
  workflowOf,
  workflowRuns,
} from "./ledger.ts";
import { sampleMachines } from "./machines.ts";
import { hasTrend } from "./shared.ts";

/** A made-up Stat for the sample reports: `runs` around `medianS` seconds. */
export function sampleStat(medianS: number, runs: number, trend: number | null = null): Stat {
  return {
    runs,
    successes: Math.round(runs * 0.96),
    samples: Math.min(runs, 50),
    confidence: runs === 0 ? "none" : runs < 5 ? "few" : runs < 20 ? "low" : "ok",
    medianMs: runs ? medianS * 1000 : null,
    p90Ms: runs ? medianS * 1300 : null,
    waitMs: runs ? 6000 : null,
    trend,
  };
}

/** A runner of the sample's (ledger.ts) as the reports name it. */
export function sampleEnvironment({
  key,
  label,
  provider,
}: Pick<SampleRunner, "key" | "label" | "provider">): Environment {
  if (provider !== "machine") {
    const github = provider === "github";
    // GitHub's runners go by their rate, as in the price book.
    const size = runnerSize(provider, github ? key.slice("github:".length) : label);
    return {
      key,
      label,
      detail: github ? "GitHub-hosted" : providerName(provider),
      ...(size && { size }),
    };
  }
  const { source, device } = sampleMachines().find(({ id }) => key === `machine:${id}`) ?? {};
  return {
    key,
    label,
    detail: [device?.model, device?.chip].filter(Boolean).join(" · "),
    machine: {
      source: source ?? "connect",
      kind: device?.kind ?? null,
      model: device?.model ?? null,
    },
  };
}

// How the jobs' times have moved since the window before.
const TRENDS: Record<string, number> = {
  "acme/app CI": 0.12,
  "acme/app CI test": 0.18,
  "acme/app CI lint": -0.31,
  "acme/api CI": -0.08,
};

// A matrix job's legs, each with its share of the runs' usual time.
const LEGS: Record<string, [name: string, pace: number][]> = {
  "acme/app CI test": [
    ["test (node 22)", 0.96],
    ["test (node 24)", 1.01],
  ],
};

/** What some lanes add up to on one runner. A machine picks up its jobs at once. */
function laneStat(lanes: Lane[], trend: number | null = null, pace = 1): Stat {
  const { runs } = tally(lanes);
  return {
    ...sampleStat(Math.round(lengthAt(lanes, 0.5) * pace), runs, trend),
    p90Ms: Math.round(lengthAt(lanes, 0.9) * pace) * 1000,
    waitMs: lanes[0]!.runner.provider === "machine" ? 2000 : 6000,
  };
}

/** Everything on one runner: a hosted one's times go by its size alone. */
function runnerStat(lanes: Lane[]): Stat {
  const { runner } = lanes[0]!;
  const stat = laneStat(lanes);
  if (runner.provider === "machine") return stat;
  return {
    ...stat,
    medianMs: hostedSeconds(runner) * 1000,
    p90Ms: hostedSeconds(runner, 0.9) * 1000,
  };
}

const byRunner = (lanes: Lane[]) => groupLanes(lanes, (lane) => lane.runner.key);

const statsByRunner = (lanes: Lane[], trend: number | null, pace = 1) =>
  Object.fromEntries(byRunner(lanes).map(([key, each]) => [key, laneStat(each, trend, pace)]));

/** How long a runner's jobs take against the baseline's, over the jobs both ran. */
function against(baseline: Lane[], lanes: Lane[]) {
  const ratios = lanes.flatMap((lane) => {
    const same = baseline.find((each) => jobOf(each) === jobOf(lane));
    return same ? [lane.seconds / same.seconds] : [];
  });
  return { ratio: sum(ratios, (ratio) => ratio) / ratios.length, sharedJobs: ratios.length };
}

/** How long the sample's jobs (ledger.ts) took over `days`. */
export function sampleJobTimes(days: number): JobTimesReport {
  const lanes = sampleLanes(days);
  const baseline = RUNNERS.github2.key;
  const minSharedJobs = 3;
  const compared = hasTrend(days);
  const trendOf = (key: string) => (compared ? (TRENDS[key] ?? null) : null);
  const onBaseline = lanes.filter((lane) => lane.runner.key === baseline);
  return {
    days,
    trend: compared,
    sampleCap: 50,
    fewRuns: 5,
    minSharedJobs,
    baseline,
    environments: byRunner(lanes).map(([key, rows]) => {
      const versus = against(onBaseline, rows);
      return {
        ...sampleEnvironment(rows[0]!.runner),
        stat: runnerStat(rows),
        missed: key === RUNNERS.adaMbp.key ? 2 : 0,
        versus: key !== baseline && versus.sharedJobs >= minSharedJobs ? versus : null,
      };
    }),
    workflows: groupLanes(lanes, workflowOf).map(([key, rows]) => {
      const { repository, workflow } = rows[0]!;
      const jobs = groupLanes(rows, jobOf);
      const { runSeconds, cost } = tally(rows);
      const runs = workflowRuns(rows);
      // A run takes as long as its slowest job.
      const slowest = jobs
        .map(([, each]) => each)
        .toSorted((a, b) => lengthAt(b, 0.5) - lengthAt(a, 0.5))[0]!;
      const fastest = byRunner(rows)
        .map(([environment, each]) => ({ environment, ...against(onBaseline, each) }))
        .filter(({ sharedJobs, ratio }) => sharedJobs > 0 && ratio < 1)
        .toSorted((a, b) => a.ratio - b.ratio)[0];
      return {
        repositoryId: REPOSITORIES[repository],
        repository,
        workflow,
        wall: {
          ...sampleStat(Math.round(lengthAt(slowest, 0.5)), runs, trendOf(key)),
          p90Ms: Math.round(lengthAt(slowest, 0.9)) * 1000,
        },
        usd: cost / runs,
        environments: byRunner(rows).map(([environment]) => environment),
        fastest: fastest ? { environment: fastest.environment, ratio: fastest.ratio } : null,
        runMs: Math.round(runSeconds * 1000),
        spentUsd: cost,
        jobs: jobs.map(([job, each]) => ({
          name: each[0]!.job,
          byEnvironment: statsByRunner(each, trendOf(job)),
          ...(LEGS[job] && {
            legs: LEGS[job].map(([name, pace]) => ({
              name,
              byEnvironment: statsByRunner(each, null, pace),
            })),
          }),
        })),
      };
    }),
  };
}
