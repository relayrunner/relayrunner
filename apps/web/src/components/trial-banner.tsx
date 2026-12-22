import type { PlanTrial } from "@relayrunner/api-types";
import { Link, useMatch, useMatchRoute } from "@tanstack/react-router";
import { ArrowRightIcon, HourglassIcon } from "lucide-react";
import { trialEnd, trialTitle } from "@/lib/trial";

/** A thin bar over every page during a free trial, linking to the Plan page, which says it itself. */
export function TrialBanner({ trial }: { trial: PlanTrial }) {
  const matchRoute = useMatchRoute();
  const billingTab = useMatch({
    from: "/_authed/_workspace/billing",
    shouldThrow: false,
    select: (match) => match.loaderData?.view,
  });
  const onPlan = billingTab === "plan" || matchRoute({ to: "/settings/plan" });
  if (onPlan || Date.parse(trial.endsAt) <= Date.now()) return null;
  return (
    <Link
      to="/settings/plan"
      className="flex items-center gap-2.5 border-b border-primary/30 bg-primary/10 px-4 py-2 text-[13px] transition-colors hover:bg-primary/15 sm:px-8"
    >
      <HourglassIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{trialTitle(trial.plan)}</span>
        <span className="text-muted-foreground"> · {trialEnd(trial.endsAt)}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
        View plan
        <ArrowRightIcon aria-hidden className="size-3.5" />
      </span>
    </Link>
  );
}
