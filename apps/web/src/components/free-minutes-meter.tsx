import { type FreeMinutesProvider, RUNNER_LABELS } from "@relayrunner/runner-order";
import { QuotaMeter } from "@/components/quota-meter";
import { type FreeMinutes } from "@/lib/free-minutes";
import { allowanceName, allowanceResets, allowanceTitle, includedUsd } from "@/lib/allowance";
import { cn } from "@/lib/utils";

// Blacksmith's and Groundbox's free minutes this month as a bar, like GitHub's included minutes,
// and Boat's included VM time in dollars: on their provider pages' Connection tab and on the Router.

const count = (n: number) => Math.round(n).toLocaleString("en-US");

/** Boat's wallet, which pays past the included time: "$52.40 in wallet". */
const walletText = (usd: number) =>
  `${usd.toLocaleString("en-US", { style: "currency", currency: "USD" })} in wallet`;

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
  const boat = provider === "boat";
  // Blacksmith, Checklane and Jog count free minutes as 2-vCPU minutes, so a 4-vCPU minute uses two.
  const unit = provider === "groundbox" || boat ? "min" : "2-vCPU min";
  const amount = (n: number) => (boat ? includedUsd(n, minutes) : count(n));
  const pace = full
    ? boat
      ? "past included"
      : `${count(used - quota)} ${unit} past free`
    : burnRatePerHour
      ? `${count(burnRatePerHour)} min/hour`
      : null;
  return (
    <div className="grid gap-1.5 rounded-lg border bg-well px-3 py-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
        <span>
          <span className="text-muted-foreground">{allowanceTitle(provider)} </span>
          <span className="font-mono tabular-nums">
            {amount(Math.min(used, quota))} / {amount(quota)}
          </span>
          <span className="text-muted-foreground">{boat ? " used" : " this month"}</span>
          <span className={cn("ml-1.5 font-mono tabular-nums", full && "text-run")}>
            {full ? "100" : Math.floor((used / quota) * 100)}%
          </span>
        </span>
        <span className="text-muted-foreground">
          {pace && `${pace} · `}
          {boat && minutes.balanceUsd != null && `${walletText(minutes.balanceUsd)} · `}
          resets {allowanceResets(minutes)}
        </span>
      </div>
      <QuotaMeter
        label={`${RUNNER_LABELS[provider]} ${allowanceName(provider)} used this ${boat ? "period" : "month"}`}
        used={used}
        quota={quota}
      />
    </div>
  );
}
