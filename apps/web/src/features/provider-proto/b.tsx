// Direction B: one quiet column of rows. Each says its answer on one line and opens in place.
import { providerPlans } from "@relayrunner/providers";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { clock, medianText, plural } from "@/lib/job-times";
import { ACTIVE_STATES } from "@/lib/evaluations";
import { costText } from "@/lib/providers";
import { cn } from "@/lib/utils";
import { MachineList, Plans, Workflows } from "./lists";
import {
  CHART_TITLES,
  Links,
  machinesOf,
  type Metric,
  priceRange,
  type ProtoProps,
  SetupSteps,
  UsageChart,
  useEvaluations,
  useFacts,
  useTrends,
} from "./shared";

export function DirectionB(props: ProtoProps) {
  const { report, rangePicker, fresh, evaluable, catalog, reconnect, connection } = props;
  const { provider } = report;
  const machines = machinesOf({ report, catalog });
  const evaluations = useEvaluations(provider, evaluable);
  const facts = useFacts(props);
  const ready = facts.filter((f) => f.done);
  const plans = providerPlans(provider)?.plans;
  const usedCount = machines.filter((m) => m.jobs).length;
  const running = evaluations.filter((e) => ACTIVE_STATES.includes(e.state)).length;
  const workflows = new Set([
    ...report.workflows.map((w) => `${w.repository}/${w.workflow}`),
    ...evaluations.map((e) => `${e.repository}/${e.workflow}`),
  ]).size;
  return (
    <div className="grid max-w-4xl gap-8">
      {reconnect}
      {fresh ? <SetupSteps {...props} /> : <Usage {...props} picker={rangePicker} />}
      <div className="border-t">
        {machines.length > 0 && (
          <Fold
            title="Machines"
            answer={
              usedCount
                ? `${usedCount} of ${machines.length} used`
                : plural(machines.length, "machine")
            }
            end={`${priceRange(machines)} a minute`}
          >
            <MachineList report={report} machines={machines} />
          </Fold>
        )}
        {workflows > 0 && (
          <Fold
            title="Workflows"
            answer={plural(workflows, "workflow")}
            end={
              running
                ? `${plural(running, "evaluation")} running`
                : evaluations.length
                  ? plural(evaluations.length, "evaluation")
                  : null
            }
          >
            <Workflows report={report} evaluations={evaluations} evaluable={evaluable} />
          </Fold>
        )}
        {plans && (
          <Fold title="Plans" answer={plural(plans.length, "plan")} end={entryFee(plans)}>
            <div className="max-w-md">
              <Plans provider={provider} />
            </div>
          </Fold>
        )}
        <Fold
          title="Connection"
          answer={
            ready
              .filter((f) => f.key !== "router")
              .map((f) => (f.key === "balance" ? `${f.value} balance` : f.label))
              .join(", ") || "Not connected"
          }
          end={facts.find((f) => f.key === "router")?.value}
          open={props.managing}
          onOpen={props.onManage}
        >
          {connection}
        </Fold>
      </div>
      <Links provider={provider} />
    </div>
  );
}

/** "From $20 a month", or that the cheapest plan has no fee. */
function entryFee(plans: readonly { feeUsd?: number | null }[]) {
  const fees = plans.flatMap((p) => (typeof p.feeUsd === "number" ? [p.feeUsd] : []));
  if (!fees.length) return null;
  const low = Math.min(...fees);
  return low ? `From $${low.toLocaleString("en-US")} a month` : "No monthly fee to start";
}

function Fold({
  title,
  answer,
  end,
  open,
  onOpen,
  children,
}: {
  title: string;
  answer: ReactNode;
  end?: ReactNode;
  open?: boolean;
  onOpen?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [own, setOwn] = useState(false);
  const shown = open ?? own;
  return (
    <section className="border-b">
      <h2>
        <button
          type="button"
          aria-expanded={shown}
          onClick={() => (onOpen ?? setOwn)(!shown)}
          className="group flex w-full items-center gap-x-4 py-4 text-left text-sm"
        >
          <span className="w-24 shrink-0 text-base font-semibold sm:w-32">{title}</span>
          <span className="min-w-0 flex-1 truncate">{answer}</span>
          <span className="hidden truncate text-muted-foreground tabular-nums sm:block">{end}</span>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform group-hover:text-foreground",
              shown && "rotate-90",
            )}
          />
        </button>
      </h2>
      {shown && <div className="pb-8">{children}</div>}
    </section>
  );
}

/** One big number over its chart, with the rest as a line of quiet ones to switch to. */
function Usage({ report, range, picker }: ProtoProps & { picker: ReactNode }) {
  const [metric, setMetric] = useState<Metric>("minutes");
  const trends = useTrends(report.provider, range);
  const share = report.jobs ? (report.runnerFailures / report.jobs) * 100 : 0;
  const items: { metric: Metric; label: string; value: string }[] = [
    { metric: "minutes", label: "estimated cost", value: costText(report) },
    { metric: "jobs", label: "jobs", value: report.jobs.toLocaleString("en-US") },
    { metric: "run", label: "typical job", value: medianText(report.stat) },
    { metric: "wait", label: "queue wait", value: clock(report.stat.waitMs) },
    { metric: "failures", label: "runner failures", value: `${share.toFixed(1)}%` },
  ];
  const lead = items.find((i) => i.metric === metric)!;
  if (!report.jobs)
    return (
      <div className="flex items-center justify-between text-muted-foreground">
        No jobs in this range.
        {picker}
      </div>
    );
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <span className="text-5xl font-semibold tracking-[-0.02em] tabular-nums">
            {lead.value}
          </span>
          <span className="text-muted-foreground">{lead.label}</span>
        </div>
        {picker}
      </div>
      <h3 className="text-xs text-muted-foreground">{CHART_TITLES[metric]}</h3>
      <UsageChart
        provider={report.provider}
        range={range}
        metric={metric}
        trends={trends}
        height={180}
      />
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        {items
          .filter((item) => item !== lead)
          .map((item) => (
            <button
              key={item.metric}
              type="button"
              onClick={() => setMetric(item.metric)}
              className="text-muted-foreground tabular-nums hover:text-foreground"
            >
              <span className="font-medium">{item.value}</span> {item.label}
            </button>
          ))}
      </div>
    </div>
  );
}
