// Direction A: your numbers on the left, how it's set up on the right.
import { providerPlans } from "@relayrunner/providers";
import type { ReactNode } from "react";
import { useState } from "react";
import { Count } from "@/components/count";
import { Button } from "@/components/ui/button";
import { clock, medianText } from "@/lib/job-times";
import { costText } from "@/lib/providers";
import { minutes } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { MachineList, Plans, Workflows } from "./lists";
import {
  CHART_TITLES,
  Links,
  machinesOf,
  ManagePanel,
  Mark,
  type Metric,
  type ProtoProps,
  SetupSteps,
  UsageChart,
  useEvaluations,
  useFacts,
  useTrends,
} from "./shared";

export function DirectionA(props: ProtoProps) {
  const { report, range, rangePicker, fresh, evaluable, catalog, reconnect, manager } = props;
  const { provider } = report;
  const machines = machinesOf({ report, catalog });
  const evaluations = useEvaluations(provider, evaluable);
  const facts = useFacts(props);
  const rows = report.workflows.length + evaluations.length;
  return (
    <div className="grid items-start gap-x-12 gap-y-10 @min-[60rem]/provider:grid-cols-[minmax(0,1fr)_17rem]">
      <div className="grid min-w-0 gap-10">
        {reconnect}
        {fresh ? (
          <Section title="Set up">
            <SetupSteps {...props} />
          </Section>
        ) : (
          <Section title="Your usage" aside={rangePicker}>
            {report.jobs ? (
              <Usage {...props} range={range} />
            ) : (
              <p className="py-6 text-sm text-muted-foreground">No jobs in this range.</p>
            )}
          </Section>
        )}
        {machines.length > 0 && (
          <Section title="Machines">
            <MachineList report={report} machines={machines} />
          </Section>
        )}
        {rows > 0 && (
          <Section title="Workflows">
            <Workflows report={report} evaluations={evaluations} evaluable={evaluable} />
          </Section>
        )}
      </div>

      <aside className="grid gap-8 text-sm @min-[60rem]/provider:sticky @min-[60rem]/provider:top-8">
        <div className="grid gap-3">
          <div className="flex h-8 items-center justify-between">
            <h2 className="font-semibold">Connection</h2>
            {manager && (
              <Button size="xs" variant="ghost" onClick={() => props.onManage(true)}>
                Manage
              </Button>
            )}
          </div>
          <ul className="grid gap-3">
            {facts.map((fact) => (
              <li key={fact.key} className="flex items-start gap-2.5">
                <span className="mt-0.5">
                  <Mark done={fact.done} />
                </span>
                <span className="grid min-w-0 flex-1">
                  <span>{fact.label}</span>
                  <span className="text-muted-foreground">{fact.value}</span>
                </span>
                {fact.action}
              </li>
            ))}
          </ul>
        </div>
        {providerPlans(provider) && (
          <div className="grid gap-3 border-t pt-6">
            <h2 className="font-semibold">Plans</h2>
            <Plans provider={provider} first={3} />
          </div>
        )}
        <Links provider={provider} className="border-t pt-6" />
      </aside>
      <ManagePanel {...props} />
    </div>
  );
}

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid min-w-0 gap-3">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** Five numbers, each the button that draws its own chart under them. */
function Usage({ report, range }: ProtoProps) {
  const [metric, setMetric] = useState<Metric>("minutes");
  const trends = useTrends(report.provider, range);
  const share = report.jobs ? (report.runnerFailures / report.jobs) * 100 : 0;
  const items: { metric: Metric; label: string; value: ReactNode; unit: string }[] = [
    {
      metric: "minutes",
      label: "Est. cost",
      value: costText(report),
      unit: `${minutes(report.billedMinutes)} min`,
    },
    {
      metric: "jobs",
      label: "Jobs",
      value: <Count value={report.jobs} />,
      unit: `${Math.round(report.jobs / Math.max(report.days, 1))} a day`,
    },
    { metric: "run", label: "Job time", value: medianText(report.stat), unit: "Median" },
    { metric: "wait", label: "Queue wait", value: clock(report.stat.waitMs), unit: "Median" },
    {
      metric: "failures",
      label: "Runner failures",
      value: `${share.toFixed(1)}%`,
      unit: `${report.runnerFailures} of ${report.jobs.toLocaleString("en-US")}`,
    },
  ];
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div className="grid grid-cols-2 border-b @min-[40rem]/provider:grid-cols-5">
        {items.map((item) => {
          const on = item.metric === metric;
          return (
            <button
              key={item.metric}
              type="button"
              aria-pressed={on}
              onClick={() => setMetric(item.metric)}
              className={cn(
                "grid content-start gap-0.5 border-b-2 px-4 py-3 text-left transition-colors last:max-[40rem]:col-span-2",
                on ? "border-foreground" : "border-transparent hover:bg-raised-2/50",
              )}
            >
              <span className="text-xs text-muted-foreground">{item.label}</span>
              <span className={cn("text-xl font-semibold tabular-nums", !on && "text-ink-2")}>
                {item.value}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">{item.unit}</span>
            </button>
          );
        })}
      </div>
      <div className="grid gap-2 p-4">
        <h3 className="text-xs text-muted-foreground">{CHART_TITLES[metric]}</h3>
        <UsageChart provider={report.provider} range={range} metric={metric} trends={trends} />
      </div>
    </div>
  );
}
