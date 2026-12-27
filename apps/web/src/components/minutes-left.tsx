import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { useActionsUsage } from "@/components/actions-minutes";
import { ProviderMark } from "@/components/providers";
import { QuotaMeter } from "@/components/quota-meter";
import { Card } from "@/components/ui/card";
import { allFreeMinutesQuery } from "@/lib/free-minutes";
import { nextToRunOut, minutesLeft } from "@/lib/minutes-left";
import { useProviderApps } from "@/lib/provider-apps";
import { runnerOrderQuery } from "@/lib/runners-page";
import { shortDate, utcShortDate } from "@/lib/time-zone";

const count = (n: number) => Math.round(n).toLocaleString("en-US");

/** This month's included and free minutes left on each provider in the runner order. */
export function MinutesLeftPanel({ workspaceId }: { workspaceId: string }) {
  const order = useQuery(runnerOrderQuery(workspaceId)).data;
  const free = useQuery(allFreeMinutesQuery).data;
  const { usage } = useActionsUsage();
  const installedApps = useProviderApps(workspaceId);
  if (!order || !free) return null;
  const keys = order.order.steps.map((step) => step.key);
  const rows = minutesLeft(keys, free, usage?.accounts ?? [], installedApps, Date.now());
  if (rows.length === 0) return null;
  const next = nextToRunOut(rows);
  return (
    <Card className="@container gap-0 divide-y divide-line-soft overflow-hidden py-0 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-4">
        <div className="min-w-0">
          <h2 className="text-base leading-5 font-semibold">Free minutes left</h2>
          <p className="mt-1 text-[13px] text-muted-foreground">
            This month's included and free minutes, whatever range is picked above.
            {next && ` At this pace, ${next.label} runs out next, around ${shortDate(next.at)}.`}
          </p>
        </div>
        <Link
          to="/router"
          className="flex shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground"
        >
          Change caps
          <ArrowRightIcon aria-hidden className="size-3.5" />
        </Link>
      </div>
      {rows.map(({ id, key, label, unit, minutes }) => (
        <div
          key={id}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 py-3 @min-[42rem]:grid-cols-[13rem_minmax(0,1fr)_10rem_9rem]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <ProviderMark provider={key} className="size-4" />
            <span className="truncate">{label}</span>
            {unit && <span className="shrink-0 text-xs text-muted-foreground">{unit}</span>}
          </span>
          {minutes ? (
            <>
              <span className="@max-[42rem]:order-3 @max-[42rem]:col-span-2">
                <QuotaMeter
                  label={`${label} minutes used this month`}
                  used={minutes.used}
                  quota={minutes.quota}
                />
              </span>
              <span className="text-right tabular-nums">
                {minutes.used >= minutes.quota
                  ? "None left"
                  : `${count(minutes.quota - minutes.used)} of ${count(minutes.quota)} left`}
              </span>
              <span className="text-[13px] text-muted-foreground @max-[42rem]:order-4 @max-[42rem]:col-span-2 @min-[42rem]:text-right">
                {minutes.outAt !== null
                  ? `Out around ${shortDate(minutes.outAt)}`
                  : minutes.resetsAt && `Resets ${utcShortDate(minutes.resetsAt)}`}
              </span>
            </>
          ) : (
            <span className="text-right text-[13px] text-muted-foreground @min-[42rem]:col-span-3">
              Couldn't read its minutes
            </span>
          )}
        </div>
      ))}
    </Card>
  );
}
