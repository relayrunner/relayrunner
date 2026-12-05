// The Router page's "Couldn't route" card, in the rail under the week of routing: why jobs found
// nowhere to run this week, each reason with where to fix it and the latest job that hit it.
// Hidden while every job found a runner.
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { useState } from "react";
import { timeAgo } from "@/lib/activity";
import { runUrl } from "@/lib/evaluations";
import { plural } from "@/lib/job-times";
import {
  type FailedJob,
  getUnroutable,
  reasonCode,
  reasonFix,
  reasonText,
  type UnroutableReason,
  UNROUTABLE_DAYS,
} from "@/lib/unroutable";
import { cn, exact } from "@/lib/utils";

// Reasons shown before "Show all".
const SHOWN = 4;
const LINK = "text-go hover:text-go-hover";

export function UnroutableCard({
  workspaceId,
  className,
}: {
  workspaceId: string;
  className?: string;
}) {
  // The page works without it, so a failed read shows nothing.
  const { data: report } = useQuery({
    queryKey: ["unroutable", workspaceId],
    queryFn: () => getUnroutable(workspaceId),
  });
  const [all, setAll] = useState(false);
  if (!report || report.reasons.length === 0) return null;
  const max = report.reasons[0]!.count;
  const reasons = all ? report.reasons : report.reasons.slice(0, SHOWN);

  return (
    <section
      aria-label={`Couldn't route, past ${UNROUTABLE_DAYS} days`}
      className={cn(
        "grid content-start gap-3 rounded-lg border border-border/60 bg-card px-4 py-3.5",
        className,
      )}
    >
      <div className="grid gap-0.5">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold">Couldn't route</h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {plural(report.failed, "job")}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          Each job counts once, for the reason most worth fixing.
        </p>
      </div>

      <ul className="grid gap-3">
        {reasons.map((reason) => (
          <Reason key={reasonCode(reason)} reason={reason} share={reason.count / max} />
        ))}
      </ul>

      <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs">
        <Link
          to="/activity"
          search={{ type: "job", result: "failed", days: UNROUTABLE_DAYS }}
          className={LINK}
        >
          See failed jobs in Activity
        </Link>
        {report.reasons.length > SHOWN && (
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => setAll(!all)}
          >
            {all ? "Show fewer" : `Show all ${report.reasons.length}`}
          </button>
        )}
      </div>
    </section>
  );
}

function Reason({ reason, share }: { reason: UnroutableReason; share: number }) {
  return (
    <li className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0">{reasonText(reason)}</span>
        <span className="tabular-nums">{exact(reason.count)}</span>
      </div>
      <div className="h-1.5 rounded-full bg-muted">
        <div
          className="h-1.5 rounded-full"
          style={{ width: `${Math.max(share * 100, 2)}%`, background: "var(--rr-del)" }}
        />
      </div>
      <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        <Fix reason={reason} />
        <Latest job={reason.latest} />
      </div>
    </li>
  );
}

function Fix({ reason }: { reason: UnroutableReason }) {
  const fix = reasonFix(reason);
  if (!fix) return null;
  if ("to" in fix)
    return (
      <Link
        to={fix.to}
        params={"provider" in fix ? { provider: fix.provider } : undefined}
        className={LINK}
      >
        {fix.label}
      </Link>
    );
  if ("href" in fix)
    return (
      <a href={fix.href} target="_blank" rel="noreferrer" className={LINK}>
        {fix.label}
      </a>
    );
  return <span>{fix.label}</span>;
}

// "Latest: app › CI, 2h ago", linked to the run on GitHub.
function Latest({ job }: { job: FailedJob }) {
  const name = [job.repository?.split("/").pop(), job.workflow].filter(Boolean).join(" › ");
  const when = timeAgo(job.at);
  const url =
    job.repository &&
    runUrl({ repository: job.repository, runId: job.runId }, job.runAttempt ?? undefined);
  if (!url) return <span>Latest {when}</span>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex min-w-0 items-center gap-0.5 hover:text-foreground"
      title={job.job ? `${job.repository} › ${job.workflow ?? "workflow"} / ${job.job}` : undefined}
    >
      <span className="truncate">
        Latest: {name || "run"}, {when}
      </span>
      <ArrowUpRight aria-hidden className="size-3 shrink-0" />
    </a>
  );
}
