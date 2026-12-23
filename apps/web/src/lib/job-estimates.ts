// What each routed job should take and cost on every step of a runner order
// (GET /api/workspaces/:id/job-estimates, apps/api/src/reports/job-estimates.ts).
import type { JobEstimates, OrderAlternative, StepEstimate } from "@relayrunner/api-types";
import { RUNNER_LABELS, type RunnerKey } from "@relayrunner/runner-order";
import { api } from "@/lib/api";
import { clock, plural } from "@/lib/job-times";
import { pageQuery } from "@/lib/query";
import type { OrderTarget } from "@/lib/runner-order";
import { exact } from "@/lib/utils";

/** The estimates for an order, read again once a saved change moves, adds or removes one of `steps`. */
export const jobEstimatesQuery = (
  workspaceId: string,
  { repo, router }: OrderTarget,
  steps: RunnerKey[],
) => {
  const query = new URLSearchParams({ ...(repo && { repo }), ...(router && { router }) });
  return pageQuery(["job-estimates", workspaceId, repo, router, steps], () =>
    api<JobEstimates>(`/workspaces/${encodeURIComponent(workspaceId)}/job-estimates?${query}`),
  );
};

/** "~" before a time that's a guess, or from a few or uneven runs. */
const isRough = ({ basis, varies }: StepEstimate) =>
  basis === "few" || basis === "size" || varies === true;

/** "3:10", "~3:10" when it's rough, "—" with nothing to go on. */
export const estimateTime = (step: StepEstimate) =>
  `${step.ms !== null && isRough(step) ? "~" : ""}${clock(step.ms)}`;

/** What an estimate is based on, in a sentence or two. */
export function estimateReason(step: StepEstimate): string {
  const runs = plural(step.runs, "run");
  const why = {
    runs: `From this job's last ${runs} here.`,
    few: `From only ${runs} here so far.`,
    speed: `From ${runs} on ${step.from}, adjusted for how ${plural(step.sharedJobs ?? 0, "job")} compared on both.`,
    size: `A guess from ${runs} on ${step.from}, which has as many vCPUs.`,
    none: "No runs to go by yet.",
  }[step.basis];
  return [
    why,
    step.varies && "Its times vary a lot.",
    step.ms !== null && step.usd === null && "This runner has no known price.",
  ]
    .filter(Boolean)
    .join(" ");
}

const dollars = (usd: number) => `$${usd < 100 ? usd.toFixed(2) : exact(Math.round(usd))}`;
const minutes = (ms: number) => plural(Math.max(1, Math.round(ms / 60_000)), "minute");

/** "With Depot first, 320 runs would have cost $4.10 less and taken 38 minutes longer." */
export function alternativeText({ first, runs, usdSaved, msSaved }: OrderAlternative) {
  // Under a cent or half a minute either way is the same.
  const cost =
    Math.abs(usdSaved) >= 0.01 &&
    `cost ${dollars(Math.abs(usdSaved))} ${usdSaved > 0 ? "less" : "more"}`;
  const time =
    Math.abs(msSaved) >= 30_000 &&
    `taken ${minutes(Math.abs(msSaved))} ${msSaved > 0 ? "less" : "longer"}`;
  return `With ${RUNNER_LABELS[first]} first, ${plural(runs, "run")} would have ${[cost, time].filter(Boolean).join(" and ")}.`;
}
