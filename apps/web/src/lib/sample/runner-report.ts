// One runner's report for the dev preview (lib/sample/answers.ts), like GET /api/job-times/runner.
import { DAY_MS, HOUR_MS } from "../job-times";
import type { RunnerBucket } from "../runner-days.ts";
import { zoneParts } from "../time-zone";
import { type RunnerReport, utcOffset } from "../runner-report.ts";
import { sampleEnvironment, sampleJobTimes, sampleStat } from "./job-times.ts";
import { FAILED, REPOSITORIES, type SampleRunner, sampleLanes, spread } from "./ledger.ts";
import { sampleMachines } from "./machines.ts";
import { sampleRunInfo } from "./runs.ts";
import { seededRandom } from "./shared.ts";

/** Dev preview: a made-up report for any of the sample reports' runners. */
export function sampleRunnerReport(
  key: string,
  { from, to }: { from: number; to: number },
): RunnerReport {
  const days = Math.max(1, Math.round((to - from) / DAY_MS));
  const sample = sampleJobTimes(days);
  const env = sample.environments.find((each) => each.key === key);
  const {
    missed = 0,
    stat,
    ...environment
  } = env ?? {
    // One that ran nothing in the window.
    ...sampleEnvironment({
      key,
      label: sampleMachines().find(({ id }) => key === `machine:${id}`)?.name ?? key.split(":")[1]!,
      provider: key.split(":")[0] as SampleRunner["provider"],
    }),
    stat: sampleStat(0, 0),
    missed: 0,
  };
  const random = seededRandom(key.length * 7 + 3);
  const median = stat.medianMs ?? 60_000;
  const span = to - from;
  // As the API's bucketFor cuts them.
  const bucketMs = span <= 6 * HOUR_MS ? 900_000 : span <= 2 * DAY_MS + HOUR_MS ? HOUR_MS : DAY_MS;
  const offsetMs = utcOffset() * 60_000;
  const first = Math.floor((from + offsetMs) / bucketMs) * bucketMs - offsetMs;
  const starts = Array.from(
    { length: Math.ceil((to - first) / bucketMs) },
    (_, i) => first + i * bucketMs,
  );
  // Busy in working hours on weekdays, quiet at night and at weekends.
  const weights = starts.map((start) => {
    const { hour, weekday } = zoneParts(start);
    const working = bucketMs === DAY_MS || (hour >= 9 && hour < 19);
    return (weekday % 6 === 0 ? 0.3 : 1) * (working ? 1 : 0.1) * (0.6 + random() * 0.8);
  });
  const jobs = spread(stat.runs, weights);
  const failures = spread(Math.round(stat.runs * FAILED), weights);
  const buckets = starts.map((start, i): RunnerBucket => ({
    start,
    jobs: jobs[i]!,
    failures: Math.min(failures[i]!, jobs[i]!),
    busyMs: jobs[i]! * median,
  }));
  // The jobs it takes (ledger.ts).
  const lanes = sampleLanes(days).filter((lane) => lane.runner.key === key);
  const gap = span / Math.max(14, stat.runs);
  const recent = Array.from({ length: lanes.length && 12 }, (_, index) => {
    const lane = lanes[index % lanes.length]!;
    const completedAt = to - (index + random()) * gap;
    const runMs = median * (0.7 + random() * 0.6);
    const startedAt = completedAt - runMs;
    // A few jobs to a run, as a workflow's jobs share one.
    const runId = 500 + Math.floor(index / 3);
    return {
      id: 1000 + index,
      runId,
      runAttempt: 1,
      ...sampleRunInfo(runId),
      environment: key,
      conclusion: random() > 0.9 ? "failure" : "success",
      queuedAt: startedAt - random() * 20_000,
      startedAt,
      completedAt,
      repositoryId: REPOSITORIES[lane.repository],
      repository: lane.repository,
      workflow: lane.workflow,
      name: lane.job,
    };
  });
  const connections = key.startsWith("machine:sample")
    ? [
        { at: from + span * 0.1, online: true },
        { at: from + span * 0.35, online: false },
        { at: from + span * 0.42, online: true },
        { at: from + span * 0.7, online: false },
        { at: from + span * 0.78, online: true },
      ]
    : null;
  return {
    from,
    to,
    bucketMs,
    environment,
    stat,
    missed,
    buckets,
    recent,
    connections,
  };
}
