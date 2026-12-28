import { clock, progressOf, progressText } from "@/lib/job-times";
import type { LiveJob, LiveJobs } from "@/lib/live-jobs";
import type { Machine } from "@/lib/machines";

export const jobs = (n: number) => `${n} ${n === 1 ? "job" : "jobs"}`;

/** What the Overview says about right now. A failed read must never read as "nothing running". */
export function runningSummary(live: LiveJobs | undefined, failed: boolean) {
  if (failed || !live) return { tone: "unknown", title: "Couldn't check what's running" } as const;
  const { running, queued } = live;
  if (running.length)
    return { tone: "running", title: `${jobs(running.length)} running now` } as const;
  if (queued.length)
    return { tone: "queued", title: `${jobs(queued.length)} queued, none running` } as const;
  return { tone: "idle", title: "Nothing is running right now" } as const;
}

/** Whether the Runners page lists live jobs: only with a runner that wasn't removed. */
export const hasOwnRunner = (machines: Pick<Machine, "revokedAt">[] | undefined) =>
  !!machines?.some((machine) => !machine.revokedAt);

/**
 * What follows "studio is busy": the one job it's running and how that's going, or with several,
 * when the first of them should finish. Empty when their usual times don't say.
 */
export function busyText(holding: LiveJob[], now: number) {
  const progress = holding.map((job) => progressOf(job.typical, now - job.startedAt!));
  if (holding.length === 1) {
    const [job] = holding;
    const going = progress[0] && progressText(progress[0]);
    return ` with ${job!.workflow ? `${job!.workflow} / ` : ""}${job!.name}${going ? `, ${going}` : ""}`;
  }
  const left = progress.flatMap((each) => (each?.state === "left" ? [each.leftMs] : []));
  return left.length ? `, next slot in about ${clock(Math.min(...left))}` : "";
}
