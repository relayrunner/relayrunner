// The Overview's warning that jobs found no runner in the past 24 hours: what's wrong, how many
// jobs it stopped, and where to fix it. Nothing while only a job or two did (lib/unroutable.ts).
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { TriangleAlertIcon } from "lucide-react";
import { timeAgo } from "@/lib/activity";
import { DAY_MS, plural } from "@/lib/job-times";
import { unroutableWarning } from "@/lib/unroutable";
import { getUnroutable } from "@/lib/unroutable-report";

const LINK = "font-medium underline underline-offset-2";

export function UnroutableWarning({ workspaceId }: { workspaceId: string }) {
  // Read here, not in the page's loader: loaders ship in the dashboard's first load. The page works
  // without it, so a failed read shows nothing.
  const { data } = useQuery({
    queryKey: ["unroutable", workspaceId, "24h"],
    // Not since midnight, so last night's still show.
    queryFn: () => {
      const now = Date.now();
      return getUnroutable(workspaceId, now - DAY_MS, now);
    },
  });
  const warning = unroutableWarning(data);
  if (!warning) return null;
  const { title, latestAt, others, fix } = warning;
  return (
    <section
      aria-label="Jobs that couldn't run"
      className="mb-4 flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm"
    >
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <p className="font-medium">{title}</p>
          <p className="text-muted-foreground">
            {latestAt === null
              ? "In the past 24 hours, no step in your runner order could take them."
              : `In the past 24 hours, latest ${timeAgo(latestAt)}.`}
            {others > 0 && ` ${plural(others, "more job")} couldn't run for other reasons.`}
          </p>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {"href" in fix ? (
            <a href={fix.href} target="_blank" rel="noreferrer" className={LINK}>
              {fix.label}
            </a>
          ) : (
            <Link
              to={fix.to}
              params={"provider" in fix ? { provider: fix.provider } : undefined}
              className={LINK}
            >
              {fix.label}
            </Link>
          )}
          <Link
            to="/activity"
            search={{ type: "job", result: "failed", days: 1 }}
            className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            See failed jobs
          </Link>
        </div>
      </div>
    </section>
  );
}
