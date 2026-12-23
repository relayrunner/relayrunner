// Made-up workflow reports for the dev preview (lib/sample/answers.ts): each of a workflow's runs
// sent whole to one of the runners its jobs run on (ledger.ts), so the runners compare.
import type { WorkflowReport, WorkflowRunner, WorkflowRunPoint } from "@relayrunner/api-types";
import { DAY_MS } from "@/lib/job-times";
import { median } from "../workflow-runs.ts";
import { sampleEnvironment } from "./job-times.ts";
import {
  groupLanes,
  type Lane,
  REPOSITORIES,
  RUNNERS,
  type SampleRunner,
  sampleLanes,
  spread,
  sum,
  tally,
  workflowRuns,
} from "./ledger.ts";
import { seededRandom } from "./shared.ts";

// Seconds a job usually waits for a runner: a machine takes it at once.
const waitOn = (runner: SampleRunner) => (runner.provider === "machine" ? 2 : 9);

// The most runners a report compares besides the baseline.
const COMPARED = 3;

const billed = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

export function sampleWorkflowReport(
  days: number,
  repositoryId: number,
  workflow: string | null,
  now = Date.now(),
): WorkflowReport {
  const next = seededRandom(7);
  // A standard normal draw, for log-normal job times with a long right tail.
  const gauss = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  // The workflow's jobs (ledger.ts), and the runners that took the most of them.
  const lanes = sampleLanes(days).filter(
    (lane) => REPOSITORIES[lane.repository] === repositoryId && lane.workflow === workflow,
  );
  const names = groupLanes(lanes, (lane) => lane.job);
  const baseline = RUNNERS.github2.key;
  const all = groupLanes(lanes, (lane) => lane.runner.key);
  const others = all.filter(([key]) => key !== baseline).slice(0, COMPARED);
  const runners = new Map(
    [...others, ...all.filter(([key]) => key === baseline)].map(([key, rows]) => [
      key,
      { runner: rows[0]!.runner, runs: tally(rows).runs },
    ]),
  );
  // What a job usually takes on a runner. Sent whole, a run takes jobs its runner hasn't had yet.
  const usual = (rows: Lane[], runner: SampleRunner) =>
    rows.find((lane) => (lane.runner.provider === "machine") === (runner.provider === "machine"))
      ?.seconds ?? rows[0]!.seconds;
  let runs: WorkflowRunPoint[] = [];
  let runId = 9000;
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const run = (env: string, at: number, { evaluation = false, cold = false } = {}) => {
    if (at > now) return;
    const { runner } = runners.get(env)!;
    const hour = new Date(at).getHours();
    const daysAgo = (now - at) / DAY_MS;
    // The test suite grows a little each day, and a cache fix 12 days ago cut every job by a tenth.
    const drift = (1 - daysAgo * 0.002) * (daysAgo > 12 ? 1.1 : 1);
    // A cache miss now and then, and a flaky test that needs a rerun.
    const miss = cold || next() < 0.06 ? 1.35 + next() * 0.4 : 1;
    const attempt = next() < 0.04 ? 2 : 1;
    // GitHub-hosted runners queue longer at the busiest hours.
    const busy = runner.provider === "github" && hour >= 10 && hour <= 16 ? 2.2 : 1;
    const jobs = names.map(([name, rows]) => {
      const noise = Math.exp(gauss() * 0.09) * (next() < 0.015 ? 1.8 + next() : 1);
      const ms = Math.round(usual(rows, runner) * 1000 * noise * drift * miss);
      const waitMs = Math.round(waitOn(runner) * 1000 * busy * Math.exp(gauss() * 0.6));
      return {
        name,
        environment: env,
        ms,
        waitMs,
        usd: billed(ms) * runner.perMinute,
        startMs: waitMs,
        endMs: waitMs + ms,
      };
    });
    const slowest = Math.max(...jobs.map((job) => job.endMs));
    runs.push({
      runId: (runId += 1),
      runAttempt: attempt,
      at,
      ms: slowest + 4000 + Math.round(next() * 6000),
      usd: sum(jobs, (job) => job.usd),
      environment: env,
      evaluation,
      jobs,
    });
  };
  // Which runner takes a push. A laptop only takes runs while someone is at it.
  const pick = (hour: number, weekend: boolean) => {
    const atDesk = !weekend && hour >= 9 && hour < 19;
    const weights = [...runners].map(([key, each]) =>
      key === RUNNERS.adaMbp.key && !atDesk ? 0 : each.runs,
    );
    let roll = next() * sum(weights, (weight) => weight);
    const at = weights.findIndex((weight) => (roll -= weight) < 0);
    return [...runners.keys()][Math.max(0, at)]!;
  };
  const total = workflowRuns(lanes);
  // Today's runs have all started by now.
  const hoursOf = (start: number) => Math.min(24, (now - start) / 3_600_000);
  const starts = Array.from({ length: days }, (_, day) => midnight.getTime() - day * DAY_MS);
  const isWeekend = (start: number) => [0, 6].includes(new Date(start).getDay());
  const perDay = spread(
    total,
    starts.map((start) => (isWeekend(start) ? 0.12 : 1) * (0.7 + next() * 0.6)),
  );
  for (const [day, start] of starts.entries())
    // Pushes cluster in working hours, around late morning and mid afternoon.
    for (let i = 0; i < perDay[day]!; i++) {
      const center = next() < 0.5 ? 11 : 15;
      const hour = Math.min(23.5, Math.max(6, center + gauss() * 2.2));
      run(
        pick(Math.floor(hour), isWeekend(start)),
        start + (hour / 24) * hoursOf(start) * 3_600_000,
      );
    }
  // An evaluation of a runner cloud: five runs back to back, the first cold.
  const evaluated = [...runners.values()].find(
    ({ runner }) => runner.provider !== "machine" && runner.provider !== "github",
  )?.runner.key;
  const evaluatedAt = midnight.getTime() - Math.min(days - 1, 9) * DAY_MS + 14 * 3_600_000;
  if (evaluated && names.length > 1)
    for (let i = 0; i < 5; i++)
      run(evaluated, evaluatedAt + i * 4 * 60_000, { evaluation: true, cold: i === 0 });
  runs.sort((a, b) => a.at - b.at);
  // The API reads the newest JOB_LIMIT jobs in the window (reports/workflow-compare.ts).
  let budget = 5000;
  let truncated = false;
  runs = runs
    .toReversed()
    .filter((point) => {
      budget -= point.jobs.length;
      if (budget < 0) truncated = true;
      return budget >= 0;
    })
    .toReversed();

  const reported = [...runners.values()].map(({ runner }): WorkflowRunner => {
    const env = sampleEnvironment(runner);
    const own = runs.filter((point) => point.environment === env.key);
    const jobs: WorkflowRunner["jobs"] = {};
    for (const [name] of names) {
      const list = own.flatMap((point) => point.jobs.filter((job) => job.name === name));
      if (list.length)
        jobs[name] = {
          runs: list.length,
          medianMs: median(list.map((job) => job.ms)),
          usd: median(list.flatMap((job) => job.usd ?? [])),
        };
    }
    return {
      ...env,
      runs: own.filter((point) => !point.evaluation).length,
      evaluations: own.filter((point) => point.evaluation).length,
      wholeRuns: own.length,
      medianMs: median(own.map((point) => point.ms)),
      usd: median(own.flatMap((point) => point.usd ?? [])),
      jobs,
    };
  });

  return {
    repositoryId,
    repository: lanes[0]?.repository ?? "acme/app",
    workflow,
    days,
    fewRuns: 5,
    baseline,
    jobs: names.map(([name]) => name),
    runners: reported
      .filter((runner) => runner.runs + runner.evaluations > 0)
      .sort((a, b) => b.runs + b.evaluations - (a.runs + a.evaluations)),
    runs,
    untried: ["namespace", "boat", "berrybox", "lizard", "groundbox"],
    truncated,
  };
}
