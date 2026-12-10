import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatDate } from "@/lib/time-zone";
import { api } from "@/lib/api";
import type { PlanUsage } from "@/lib/usage";
import { cn, count, exact } from "@/lib/utils";

export const Route = createFileRoute("/_authed/_workspace/settings/plan")({
  // Through api() here, not lib/usage: a route's loader is part of the first load.
  loader: () => api<PlanUsage>("/usage/plan"),
  component: PlanSettingsPage,
});

function PlanSettingsPage() {
  const usage = Route.useLoaderData();
  const { limits, meter } = usage;

  return (
    <section>
      <PageHeader className="max-w-3xl" title="Plan">
        What your workspace can use, and how much it used this month.
      </PageHeader>
      <div className="grid max-w-3xl gap-4">
        <Card className="py-4">
          <CardHeader className="px-4">
            <CardTitle className="text-sm">{usage.name} plan</CardTitle>
            <CardDescription>
              <PlanNote usage={usage} />
            </CardDescription>
          </CardHeader>
        </Card>
        <Card className="py-4">
          <CardHeader className="px-4">
            <CardTitle className="text-sm">{monthName(meter.month)}</CardTitle>
            <CardDescription>
              Monthly counts start over on the 1st, and daily ones at midnight, both in UTC.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 px-4 text-sm">
            <Meter label="Relays today" used={meter.relaysToday} limit={limits.relaysPerDay} />
            <Meter label="Relays this month" used={meter.relays} limit={null} />
            <Meter
              label="Stored jobs"
              hint="Every finished job, routed or not"
              used={meter.storedJobs}
              limit={limits.jobsPerMonth}
            />
            <Meter
              label="Routed jobs"
              hint="Jobs the Router sent to a runner"
              used={meter.routedJobs}
              limit={null}
            />
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-muted-foreground">Relays a minute</span>
              <span>
                {limits.relaysPerMinute === null
                  ? "No limit"
                  : `Up to ${exact(limits.relaysPerMinute)}`}
              </span>
            </div>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

function PlanNote({ usage }: { usage: PlanUsage }) {
  const parts: string[] = [];
  if (usage.endsAt) parts.push(`Until ${formatDate(usage.endsAt)}, then Free.`);
  if (usage.ownLimits) parts.push("Your workspace has its own limits, set by our team.");
  if (usage.plan === "free") {
    parts.push("Advanced plans are coming soon. There will always be a free plan.");
  }
  return parts.join(" ");
}

/** One count, with a bar and "of" its limit when it has one. */
function Meter({
  label,
  hint,
  used,
  limit,
}: {
  label: string;
  hint?: string;
  used: number;
  limit: number | null;
}) {
  const share = limit ? Math.min(1, used / limit) : null;
  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-4">
        <span className="text-muted-foreground">
          {label}
          {hint && <span className="hidden sm:inline"> · {hint}</span>}
        </span>
        <span className="tabular-nums" title={exact(used)}>
          {count(used)}
          {limit !== null && <span className="text-muted-foreground"> of {count(limit)}</span>}
        </span>
      </div>
      {share !== null && (
        <div
          className="h-1.5 overflow-hidden rounded-full bg-muted"
          role="meter"
          aria-label={label}
          aria-valuenow={used}
          aria-valuemax={limit ?? undefined}
        >
          <div
            className={cn("h-full rounded-full", share >= 0.9 ? "bg-amber-500" : "bg-primary")}
            style={{ width: `${share * 100}%` }}
          />
        </div>
      )}
    </div>
  );
}

/** "2026-12" → "December 2026". */
function monthName(month: string) {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}
