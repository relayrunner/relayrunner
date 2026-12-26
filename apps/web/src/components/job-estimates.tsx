import type { JobEstimate, StepEstimate } from "@relayrunner/api-types";
import { RUNNER_LABELS, type RunnerKey } from "@relayrunner/runner-order";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ProviderMark } from "@/components/providers";
import { InfoTip } from "@/components/ui/info-tip";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  alternativeText,
  estimateReason,
  estimateTime,
  jobEstimatesQuery,
} from "@/lib/job-estimates";
import { runCost } from "@/lib/job-times";
import type { OrderTarget } from "@/lib/runner-order";

/** How many jobs show before "Show N more". */
const FIRST_JOBS = 5;
/** How many other orders to name: more than two is a list to work through. */
const MAX_ALTERNATIVES = 2;

/**
 * What each routed job usually takes and costs on every runner in the order, a column each, and
 * what another order would have saved. It only shows them: nothing here changes where jobs go.
 */
export function JobEstimates({
  workspaceId,
  pick,
  steps,
  switching,
}: {
  workspaceId: string;
  /** Whose order is on show. */
  pick: OrderTarget;
  /** The runners that order can send jobs to, first to last. */
  steps: RunnerKey[];
  /** While the page still shows the order picked before, whose `steps` these are. */
  switching: boolean;
}) {
  const { data } = useQuery({
    ...jobEstimatesQuery(workspaceId, pick, steps),
    enabled: !switching,
    placeholderData: keepPreviousData,
  });
  const [showAll, setShowAll] = useState(false);
  // Nothing routed yet, or it couldn't be read: the page works without it.
  if (!data || data.jobs.length === 0) return null;
  const { order, jobs, alternatives, days } = data;
  const oneRepo = new Set(jobs.map((job) => job.repositoryId)).size === 1;

  return (
    <section aria-label="Estimates" className="grid min-w-0 rounded-xl border bg-card">
      <div className="grid gap-1.5 px-4 pt-3.5 pb-3">
        <div className="flex items-center gap-1.5">
          <h2 className="text-sm font-semibold">Estimates</h2>
          <InfoTip label="estimates">
            <p>
              What a run of each job usually takes and costs on every runner in this order, from the
              past {days} days. Point at one to see what it&rsquo;s based on. ~ marks a rough one.
            </p>
            <p>
              Time is run time, without the wait for a runner. Costs are at list prices, before
              included minutes. What another order would have saved assumes each runner had room.
            </p>
          </InfoTip>
          <span className="ml-auto text-xs text-muted-foreground">Past {days} days</span>
        </div>
        {alternatives.slice(0, MAX_ALTERNATIVES).map((each) => (
          <p key={each.first} className="text-[13px]">
            {alternativeText(each)}
          </p>
        ))}
      </div>
      {/* Five runners don't fit a phone: the jobs' names stay put while the rest scrolls. */}
      <div className="overflow-x-auto border-t">
        <TooltipProvider>
          <table className="w-full text-[13px]">
            <thead className="text-xs text-muted-foreground">
              <tr className="border-b">
                <th scope="col" className={`${NAME} py-2 text-left font-normal`}>
                  Job
                </th>
                {order.map((key) => (
                  <th key={key} scope="col" className="px-3 py-2 font-normal last:pr-4">
                    <span className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                      <ProviderMark provider={key} className="size-4 rounded-[4px]" />
                      {RUNNER_LABELS[key]}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y">
              {(showAll ? jobs : jobs.slice(0, FIRST_JOBS)).map((job) => (
                <JobEstimateRow
                  key={`${job.repositoryId}/${job.workflow}/${job.name}`}
                  job={job}
                  order={order}
                  showRepository={!oneRepo}
                />
              ))}
            </tbody>
          </table>
        </TooltipProvider>
      </div>
      {!showAll && jobs.length > FIRST_JOBS && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="border-t px-4 py-2 text-left text-xs text-muted-foreground hover:text-foreground"
        >
          Show {jobs.length - FIRST_JOBS} more
        </button>
      )}
    </section>
  );
}

const NAME =
  "sticky left-0 z-[1] w-full max-w-36 min-w-32 bg-card pr-2 pl-4 sm:max-w-0 sm:min-w-44";

function JobEstimateRow({
  job,
  order,
  showRepository,
}: {
  job: JobEstimate;
  order: RunnerKey[];
  showRepository: boolean;
}) {
  const name = [job.workflow, job.name].filter(Boolean).join(" / ");
  return (
    <tr>
      <th scope="row" className={`${NAME} py-2 text-left font-normal`} title={name}>
        <span className="block truncate">
          {job.workflow && <span className="text-muted-foreground">{job.workflow} / </span>}
          {job.name}
        </span>
        {showRepository && (
          <span className="block truncate text-xs text-muted-foreground">{job.repository}</span>
        )}
      </th>
      {order.map((key) => {
        const step = job.steps[key];
        return (
          <td key={key} className="px-3 py-2 text-right last:pr-4">
            {step ? (
              <Estimate step={step} label={`${job.name} on ${RUNNER_LABELS[key]}`} />
            ) : (
              <span
                className="text-muted-foreground"
                title={`No estimate for ${RUNNER_LABELS[key]}`}
              >
                —
              </span>
            )}
          </td>
        );
      })}
    </tr>
  );
}

/** A job's usual time on a runner over what a run costs there, with what they're based on. */
function Estimate({ step, label }: { step: StepEstimate; label: string }) {
  const time = estimateTime(step);
  const cost = runCost(step.usd);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`${label}: ${time}, ${cost}`}
          className="-mx-1 rounded px-1 text-right tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="block">{time}</span>
          <span className="block text-xs text-muted-foreground">{cost}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent className="grid max-w-64 gap-0.5">
        <span>{step.runner}</span>
        <span className="font-normal text-muted-foreground">{estimateReason(step)}</span>
      </TooltipContent>
    </Tooltip>
  );
}
