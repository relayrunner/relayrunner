// A workspace's plan usage, on its own Settings › Plan and the operator's workspace page.
import type { PlanUsage } from "@relayrunner/api-types";
import { formatDate } from "@/lib/time-zone";
import { trialEnd, trialTitle } from "@/lib/trial";
import { cn, count, exact } from "@/lib/utils";

/** This month's counts against the plan's limits, one row each. */
export function PlanMeters({ usage: { limits, meter } }: { usage: PlanUsage }) {
  return (
    <div className="grid gap-3 text-sm">
      <Meter label="Relays today" used={meter.relaysToday} limit={limits.relaysPerDay} />
      <Meter label="Relays this month" used={meter.relays} limit={null} />
      <Meter
        label="Stored jobs"
        hint="All finished jobs"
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
        <span className="text-muted-foreground">Relay rate limit</span>
        <span>
          {limits.relaysPerMinute === null
            ? "No limit"
            : `${exact(limits.relaysPerMinute)} per minute`}
        </span>
      </div>
    </div>
  );
}

/** "Paid plan", or "Free trial of Paid". */
export const planTitle = ({ name, trial }: PlanUsage) =>
  trial ? trialTitle(name) : `${name} plan`;

/** "Ends 1/5/27. Custom limits apply to this workspace.", or "" when nothing applies. */
export function planDetails(usage: PlanUsage) {
  const parts: string[] = [];
  if (usage.endsAt)
    parts.push(`${usage.trial ? trialEnd(usage.endsAt) : `Ends ${formatDate(usage.endsAt)}`}.`);
  if (usage.ownLimits) parts.push("Custom limits apply to this workspace.");
  const { relaysPerDay, relaysPerDaySoft } = usage.limits;
  if (relaysPerDaySoft && relaysPerDay !== null)
    parts.push(`Includes ${exact(relaysPerDay)} relays a day. Your jobs keep routing past that.`);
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

export /** "2026-12" → "December 2026". */
function monthName(month: string) {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}
