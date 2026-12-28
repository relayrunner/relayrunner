import { queryOptions, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { PublicRepoMark } from "@/components/public-repo";
import { Clock, JobRow, QueuedRow } from "@/components/runners-now";
import { Card } from "@/components/ui/card";
import { authDisabled } from "@/lib/auth-client";
import { useLiveRefresh } from "@/lib/live-refresh";
import { getLiveJobs, NO_LIVE_JOBS } from "@/lib/live-jobs";
import { machinesQuery } from "@/lib/machines";
import { queryClient } from "@/lib/query";
import { hasOwnRunner, jobs, runningSummary } from "@/lib/running-now";
import { currentStep, getJobSteps } from "@/lib/runs";
import { readFlag, saveFlag } from "@/lib/stored-flag";
import { cn } from "@/lib/utils";

// Once a minute, to keep the database load down.
const REFRESH_MS = 60_000;
// Each open row asks GitHub for its job, out of the 5,000 calls an hour an installation has.
const STEP_REFRESH_MS = 30_000;
const SHOWN = 3;
const OPEN_FLAG = "relayrunner:overview:running-now-open";

// Its own key: the Runners page's read answers no jobs when it fails, and this one has to say so.
const runningNowQuery = queryOptions({
  queryKey: ["overview-live-jobs"],
  queryFn: getLiveJobs,
  staleTime: REFRESH_MS / 2,
});

const DOT = {
  running: "animate-pulse bg-go",
  queued: "bg-run",
  idle: "bg-muted-foreground/50",
  unknown: "bg-destructive",
};

/**
 * The jobs running and queued right now, whatever range the rest of the page shows, with what each
 * queued one waits for. It shows only its first line until opened, and stays as it was left in this
 * browser.
 */
export function RunningNow() {
  const [open, setOpen] = useState(() => readFlag(OPEN_FLAG));
  const { data, isError } = useQuery(runningNowQuery);
  // The Runners page lists the jobs only once the workspace has a runner of its own. History lists
  // them for everyone, so it's the link until that's known.
  const machines = useQuery(machinesQuery).data?.machines;
  const ownRunners = hasOwnRunner(machines);
  useLiveRefresh(
    () => queryClient.refetchQueries({ queryKey: runningNowQuery.queryKey, exact: true }),
    { intervalMs: REFRESH_MS, enabled: !authDisabled },
  );
  if (!data && !isError)
    return (
      <div
        aria-busy
        aria-label="Loading"
        className="mb-4 h-[54px] animate-pulse rounded-xl bg-muted"
      />
    );
  const { tone, title } = runningSummary(data, isError);
  // After a failed read the last answer is old, so none of it is shown.
  const live = isError || !data ? NO_LIVE_JOBS : data;
  const { running, queued, environments } = live;
  const envs = new Map(environments.map((env) => [env.key, env]));
  const more = running.length - SHOWN;
  const link =
    "relative z-10 ml-auto flex shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground";
  return (
    <Card
      aria-label="Right now"
      className="mb-4 gap-0 divide-y divide-line-soft overflow-hidden py-0"
    >
      <div className="relative flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-4">
        <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full", DOT[tone])} />
        <h2 className="text-base leading-5 font-semibold">
          {running.length + queued.length > 0 ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => {
                saveFlag(OPEN_FLAG, !open);
                setOpen(!open);
              }}
              // A click anywhere on this line counts, except on the link, which sits above it.
              className="flex items-center gap-1 rounded-md outline-none after:absolute after:inset-0 focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              {title}
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-4 text-muted-foreground transition-transform",
                  open && "rotate-90",
                )}
              />
            </button>
          ) : (
            title
          )}
        </h2>
        <span className="text-[13px] text-muted-foreground tabular-nums">
          {queued.length > 0 && (
            <>
              {running.length > 0 && `${jobs(queued.length)} queued, `}
              {queued[0]!.queuedAt !== null && (
                <>
                  longest waiting <Clock from={queued[0]!.queuedAt} />
                </>
              )}
            </>
          )}
        </span>
        {ownRunners ? (
          <Link to="/runners" className={link}>
            {more > 0 ? `View all ${running.length}` : "View runners"}
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Link>
        ) : (
          <Link
            to="/history"
            search={tone === "running" || tone === "queued" ? { result: "running" } : {}}
            className={link}
          >
            {/* History lists runs, so the count of jobs would be wrong there. */}
            {more > 0 ? "View all" : "View history"}
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Link>
        )}
      </div>
      {open &&
        running.slice(0, SHOWN).map((job) => (
          <JobRow
            key={job.id}
            job={job}
            from={job.startedAt}
            detail={
              <>
                <span className="truncate">
                  {job.repository}
                  <PublicRepoMark repository={job.repository} /> ·{" "}
                  {envs.get(job.environment)?.label}
                </span>
                <CurrentStep jobId={job.id} />
              </>
            }
          />
        ))}
      {/* Without the machines, a wait for one would read as having none. */}
      {open &&
        machines &&
        queued
          .slice(0, SHOWN)
          .map((job) => <QueuedRow key={job.id} job={job} live={live} machines={machines} />)}
    </Card>
  );
}

/** The step a running job is on, asked of GitHub while its row shows. Nothing when that isn't known. */
function CurrentStep({ jobId }: { jobId: number }) {
  // As a running job's own panel reads them (run-sheet.tsx).
  const { data, refetch } = useQuery({
    queryKey: ["job-steps", jobId, false],
    queryFn: () => getJobSteps(jobId),
    staleTime: STEP_REFRESH_MS / 2,
    retry: false,
  });
  useLiveRefresh(refetch, { intervalMs: STEP_REFRESH_MS, enabled: !authDisabled });
  const step = currentStep(data ?? null);
  if (!step) return null;
  return (
    // On phones the step gets a line of its own.
    <span className="flex min-w-0 max-sm:basis-full" title={step.name}>
      <span aria-hidden className="mr-1.5 max-sm:hidden">
        ·
      </span>
      <span className="truncate">{step.name}</span>
      <span className="shrink-0 whitespace-pre tabular-nums">
        {" "}
        ({step.at} of {step.of})
      </span>
    </span>
  );
}
