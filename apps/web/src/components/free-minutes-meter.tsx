import { type FreeMinutesProvider, RUNNER_LABELS } from "@relayrunner/runner-order";
import { QuotaMeter } from "@/components/quota-meter";
import { utcShortDate } from "@/lib/time-zone";
import type { FreeMinutes } from "@/lib/free-minutes";
import { cn } from "@/lib/utils";

// Blacksmith's and Groundbox's free minutes this month as a bar, like GitHub's included minutes:
// on their provider pages' Connection tab and on the Router.

const count = (n: number) => Math.round(n).toLocaleString("en-US");

/** The day the next month's free minutes start: "Dec 1". */
function resets(cycleStart: string) {
  const start = new Date(cycleStart);
  const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  return utcShortDate(next);
}

/** A counted free-minutes total: used against the quota, then what ran past it. */
export function FreeMinutesMeter({
  provider,
  minutes,
}: {
  provider: FreeMinutesProvider;
  minutes: FreeMinutes;
}) {
  const { usedMinutes: used, quotaMinutes: quota, burnRatePerHour } = minutes;
  const full = used >= quota;
  // Blacksmith, Checklane and Jog count free minutes as 2-vCPU minutes, so a 4-vCPU minute uses two.
  const unit = provider === "groundbox" ? "min" : "2-vCPU min";
  const pace = full
    ? `${count(used - quota)} ${unit} past free`
    : burnRatePerHour
      ? `${count(burnRatePerHour)} min/hour`
      : null;
  return (
    <div className="grid gap-1.5 rounded-lg border bg-well px-3 py-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
        <span>
          <span className="text-muted-foreground">Free minutes </span>
          <span className="font-mono tabular-nums">
            {count(Math.min(used, quota))} / {count(quota)}
          </span>
          <span className="text-muted-foreground"> this month</span>
          <span className={cn("ml-1.5 font-mono tabular-nums", full && "text-run")}>
            {full ? "100" : Math.floor((used / quota) * 100)}%
          </span>
        </span>
        <span className="text-muted-foreground">
          {pace && `${pace} · `}resets {resets(minutes.cycleStart)}
        </span>
      </div>
      <QuotaMeter
        label={`${RUNNER_LABELS[provider]} free minutes used this month`}
        used={used}
        quota={quota}
      />
    </div>
  );
}
