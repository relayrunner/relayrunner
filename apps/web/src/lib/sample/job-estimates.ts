// What the sample's routed jobs should take and cost on each step (lib/sample/answers.ts), like GET
// /api/workspaces/:id/job-estimates. Every hosted provider takes as long for the same size of
// runner, since the times are made up and the providers are real (docs/demo.md).
import {
  type JobEstimate,
  type JobEstimates,
  orderAlternatives,
  type PlacedRuns,
  type StepEstimate,
} from "@relayrunner/api-types";
import { BASE_BOOK, labelForShape, listRate, type ProviderId } from "@relayrunner/providers";
import { activeKeys, type RunnerKey } from "@relayrunner/runner-order";
import {
  groupLanes,
  isRouted,
  jobOf,
  type Lane,
  MACHINE_SPEED,
  REPOSITORIES,
  sampleLanes,
  tally,
} from "./ledger.ts";
import { sampleRunnerOrder } from "./router.ts";
import { linuxPrice } from "./shared.ts";

const DAYS = 30;

export function sampleJobEstimates(repo: string | null, router: string | null): JobEstimates {
  const answer = sampleRunnerOrder(repo, router);
  const ownOrders = "ownOrders" in answer ? (answer.ownOrders ?? []) : [];
  const order = activeKeys(answer.order);
  const lanes = sampleLanes(DAYS).filter(
    (lane) =>
      isRouted(lane) &&
      // The sample's relays ask for no router config, so none has jobs.
      !router &&
      (repo
        ? lane.repository === repo
        : !ownOrders.some(({ repository }) => repository === lane.repository)),
  );
  const jobs = groupLanes(lanes, jobOf).map(([, each]) => ({
    lanes: each,
    steps: stepsOf(each, order),
    placed: each.map((lane): PlacedRuns => ({
      step: lane.runner.provider,
      passed: order.slice(0, Math.max(0, stepAt(order, lane))),
      runs: lane.runs,
    })),
  }));
  return {
    days: DAYS,
    order,
    jobs: jobs.map(({ lanes: each, steps }): JobEstimate => {
      const { repository, workflow, job } = each[0]!;
      const { runs } = tally(each);
      return {
        repositoryId: REPOSITORIES[repository],
        repository,
        workflow,
        name: job,
        runs,
        steps,
      };
    }),
    alternatives: orderAlternatives(order, jobs),
  };
}

const stepAt = (order: RunnerKey[], lane: Lane) =>
  order.findIndex((key) => key === lane.runner.provider);

function stepsOf(lanes: Lane[], order: RunnerKey[]): JobEstimate["steps"] {
  const steps: JobEstimate["steps"] = {};
  // A job whose first choice is further down the order can't run on the steps above it.
  const first = Math.max(
    0,
    ...lanes.filter((lane) => lane.route === "first").map((lane) => stepAt(order, lane)),
  );
  for (const [at, key] of order.entries()) {
    const own = lanes.filter((lane) => lane.runner.provider === key);
    if (at < first && own.length === 0) continue;
    const step = own.length > 0 ? ranOn(own) : neverRan(lanes, key);
    if (step) steps[key] = step;
  }
  return steps;
}

const estimate = (
  runner: string,
  seconds: number,
  perMinute: number,
): Pick<StepEstimate, "runner" | "ms" | "usd"> => ({
  runner,
  ms: Math.round(seconds * 1000),
  usd: Math.ceil(seconds / 60) * perMinute,
});

// The report keeps a job's newest 50 runs on each runner.
const runsBehind = (lanes: Lane[]) => Math.min(50, tally(lanes).runs);

function ranOn(lanes: Lane[]): StepEstimate {
  const { runner, seconds } = lanes[0]!;
  return {
    ...estimate(
      runner.provider === "machine" ? "Self-hosted" : runner.label,
      seconds,
      runner.perMinute,
    ),
    basis: "runs",
    runs: runsBehind(lanes),
  };
}

function neverRan(lanes: Lane[], key: RunnerKey): StepEstimate | null {
  const hosted = lanes.find((lane) => lane.runner.provider !== "machine");
  const from = hosted ?? lanes[0]!;
  const seconds = from.seconds / (hosted ? 1 : MACHINE_SPEED);
  if (key === "machine")
    return {
      ...estimate("Self-hosted", seconds * MACHINE_SPEED, 0),
      basis: "speed",
      runs: runsBehind([from]),
      from: from.runner.label,
      sharedJobs: 6,
    };
  const vcpus = hosted?.runner.vcpus ?? 2;
  const system = hosted?.runner.system ?? "linux";
  if (system === "gpu") return null;
  const label = labelForShape(key, system, vcpus, { runId: 0 });
  const perMinute =
    system === "linux"
      ? linuxPrice(key, vcpus)
      : label && key !== "github"
        ? listRate(BASE_BOOK, key as ProviderId, label)
        : null;
  if (!label || perMinute === null) return null;
  return {
    ...estimate(label, seconds, perMinute),
    basis: "size",
    runs: runsBehind([from]),
    from: from.runner.label,
  };
}
