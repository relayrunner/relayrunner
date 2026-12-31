// Direction C: the machines are the page. Pick one to see its price and how your jobs did on it.
import { providerPlans } from "@relayrunner/providers";
import { minuteText } from "@relayrunner/providers/runner-table";
import { type ReactNode, useState } from "react";
import { layout, PLATFORM_COLORS, placed } from "@/components/machine-prices";
import { Button } from "@/components/ui/button";
import { clock, medianText } from "@/lib/job-times";
import { costText } from "@/lib/providers";
import { cn, count } from "@/lib/utils";
import { Plans, Workflows } from "./lists";
import {
  Links,
  machinesOf,
  machineTitle,
  ManagePanel,
  Mark,
  type ProtoProps,
  reportRow,
  SetupSteps,
  UsageChart,
  type Used,
  useEvaluations,
  useFacts,
  useTrends,
} from "./shared";

export function DirectionC(props: ProtoProps) {
  const { report, catalog, rangePicker, range, fresh, evaluable, reconnect, manager } = props;
  const { provider } = report;
  const machines = machinesOf({ report, catalog });
  const evaluations = useEvaluations(provider, evaluable);
  const facts = useFacts(props);
  const [picked, setPicked] = useState<string | null>(null);
  const idOf = (m: Used) => `${m.system}/${m.label}`;
  const machine = machines.find((m) => idOf(m) === picked) ?? machines[0];
  const share = report.jobs ? (report.runnerFailures / report.jobs) * 100 : 0;
  const totals: [string, string][] = [
    ["Est. cost", costText(report)],
    ["Jobs", report.jobs.toLocaleString("en-US")],
    ["Typical job", medianText(report.stat)],
    ["Queue wait", clock(report.stat.waitMs)],
    ["Runner failures", `${share.toFixed(1)}%`],
  ];
  return (
    <div className="grid gap-10">
      {reconnect}
      {fresh ? (
        <SetupSteps {...props} wide />
      ) : (
        <div className="flex flex-wrap items-end justify-between gap-x-10 gap-y-4 border-y py-4">
          <dl className="flex flex-wrap gap-x-10 gap-y-4">
            {totals.map(([label, value]) => (
              <div key={label} className="grid">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="text-xl font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          {rangePicker}
        </div>
      )}

      {machine && (
        <section className="grid gap-4">
          <h2 className="font-semibold">Machines</h2>
          <div className="grid overflow-hidden rounded-xl border bg-card @min-[60rem]/provider:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
            <Grid
              {...props}
              machine={machine}
              onPick={(system, label) => setPicked(`${system}/${label}`)}
            />
            <Detail report={report} range={range} machine={machine} />
          </div>
        </section>
      )}

      <div className="grid gap-x-12 gap-y-10 @min-[60rem]/provider:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
        <section className="grid min-w-0 content-start gap-3">
          {(report.workflows.length > 0 || evaluations.length > 0) && (
            <>
              <h2 className="flex h-8 items-center font-semibold">Workflows</h2>
              <Workflows report={report} evaluations={evaluations} evaluable={evaluable} />
            </>
          )}
        </section>
        <div className="grid min-w-0 content-start gap-8 text-sm">
          <section className="grid gap-3">
            <div className="flex h-8 items-center justify-between">
              <h2 className="text-base font-semibold">Connection</h2>
              {manager && (
                <Button size="xs" variant="ghost" onClick={() => props.onManage(true)}>
                  Manage
                </Button>
              )}
            </div>
            <ul className="border-t">
              {facts.map((fact) => (
                <li key={fact.key} className="flex items-center gap-2.5 border-b py-2.5">
                  <Mark done={fact.done} />
                  <span>{fact.label}</span>
                  <span className="ml-auto text-right text-muted-foreground">{fact.value}</span>
                  {fact.action}
                </li>
              ))}
            </ul>
          </section>
          {providerPlans(provider) && (
            <section className="grid gap-3">
              <h2 className="text-base font-semibold">Plans</h2>
              <Plans provider={provider} first={3} />
            </section>
          )}
          <Links provider={provider} />
        </div>
      </div>
      <ManagePanel {...props} />
    </div>
  );
}

/** Systems down, vCPUs across. A machine your jobs ran on carries a bar for its share of them. */
function Grid({
  report,
  catalog,
  machine,
  onPick,
}: ProtoProps & { machine: Used; onPick: (system: string, label: string) => void }) {
  const { rows, columns } = layout(report.provider, catalog, report.runners);
  // Machines jobs ran on that the price list leaves out sit under the grid.
  const others = machinesOf({ report, catalog }).filter(
    (m) =>
      m.jobs > 0 &&
      !rows.some((r) => r.name === m.system && r.cells.some((cell) => cell.label === m.label)),
  );
  const most = Math.max(...rows.flatMap((row) => row.cells.map((cell) => cell.jobs)), 1);
  return (
    <div className="overflow-x-auto p-4">
      <div
        className="grid min-w-fit gap-1"
        style={{ gridTemplateColumns: `6.5rem repeat(${columns.length}, minmax(5rem, 1fr))` }}
      >
        <span className="sticky left-0 z-10 bg-card text-xs text-muted-foreground">vCPUs</span>
        {columns.map((n) => (
          <span key={n} className="pl-2.5 text-xs text-muted-foreground tabular-nums">
            {n}
          </span>
        ))}
        {rows.map((row) => {
          const { slots, bySize } = placed(row.cells, columns);
          return (
            <div key={row.name} className="contents">
              <span className="sticky left-0 z-10 flex items-center gap-2 bg-card pr-2 text-sm">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full"
                  style={{ background: PLATFORM_COLORS[row.platform] }}
                />
                {row.name}
              </span>
              {slots.map((cell, i) => {
                if (!cell) return <span key={i} aria-hidden />;
                const on = machine.system === row.name && machine.label === cell.label;
                return (
                  <button
                    key={cell.label}
                    type="button"
                    aria-pressed={on}
                    onClick={() => onPick(row.name, cell.label)}
                    className={cn(
                      "grid min-h-14 content-between rounded-lg border px-2.5 py-2 text-left transition-colors",
                      on
                        ? "border-foreground bg-raised-2"
                        : "border-transparent hover:bg-raised-2/60",
                    )}
                  >
                    <span
                      className={cn(
                        "text-sm tabular-nums",
                        cell.jobs || on ? "font-medium" : "text-muted-foreground",
                      )}
                    >
                      {cell.usd ? minuteText(cell.usd) : "—"}
                    </span>
                    {cell.jobs > 0 ? (
                      <span
                        className="h-1 rounded-full bg-[var(--job-test)]"
                        style={{ width: `${Math.max((cell.jobs / most) * 100, 6)}%` }}
                      />
                    ) : (
                      !bySize &&
                      cell.size && (
                        <span className="text-xs text-muted-foreground">
                          {cell.size.vcpus} vCPU
                        </span>
                      )
                    )}
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
      {others.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1 border-t pt-3">
          {others.map((m) => (
            <button
              key={m.label}
              type="button"
              aria-pressed={machine.label === m.label}
              onClick={() => onPick(m.system, m.label)}
              className={cn(
                "rounded-lg border px-2.5 py-1.5 text-sm transition-colors",
                machine.label === m.label
                  ? "border-foreground bg-raised-2"
                  : "border-transparent hover:bg-raised-2/60",
              )}
            >
              {m.system} {machineTitle(m)}{" "}
              <span className="text-muted-foreground tabular-nums">
                {m.usd ? minuteText(m.usd) : "—"}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Detail({
  report,
  range,
  machine,
}: Pick<ProtoProps, "report" | "range"> & { machine: Used }) {
  const trends = useTrends(report.provider, range);
  const row = reportRow(report, machine);
  const [metric, setMetric] = useState<"run" | "wait" | "jobs">("run");
  // Too few jobs a day for a median: no chart rather than an empty one.
  const charted =
    row &&
    trends?.runners.some(
      (r) => r.key === row.key && (metric === "jobs" || r.points.some((p) => p[metric])),
    );
  const items: { metric: "run" | "wait" | "jobs"; label: string; value: ReactNode }[] = row
    ? [
        { metric: "run", label: "Typical job", value: medianText(row.stat) },
        { metric: "wait", label: "Queue wait", value: clock(row.stat.waitMs) },
        { metric: "jobs", label: "Jobs", value: count(row.jobs) },
      ]
    : [];
  return (
    <div className="grid min-w-0 content-start gap-5 border-t p-5 @min-[60rem]/provider:border-t-0 @min-[60rem]/provider:border-l">
      <div className="flex items-start justify-between gap-4">
        <div className="grid min-w-0 gap-0.5">
          <h3 className="font-semibold">
            {machine.system}, {machineTitle(machine)}
          </h3>
          <span className="truncate font-mono text-xs text-muted-foreground">{machine.label}</span>
        </div>
        {row && (
          <span className="grid text-right">
            <span className="font-semibold tabular-nums">{costText(row)}</span>
            <span className="text-xs text-muted-foreground">Est. cost</span>
          </span>
        )}
      </div>
      {row ? (
        <>
          <div className="grid grid-cols-3 gap-1">
            {items.map((item) => (
              <button
                key={item.metric}
                type="button"
                aria-pressed={metric === item.metric}
                onClick={() => setMetric(item.metric)}
                className={cn(
                  "grid rounded-lg px-2.5 py-2 text-left",
                  metric === item.metric ? "bg-raised-2" : "hover:bg-raised-2/60",
                )}
              >
                <span className="text-xs text-muted-foreground">{item.label}</span>
                <span className="font-semibold tabular-nums">{item.value}</span>
              </button>
            ))}
          </div>
          {charted && (
            <UsageChart
              provider={report.provider}
              range={range}
              metric={metric}
              trends={trends}
              focus={row.key}
              height={150}
            />
          )}
        </>
      ) : (
        <dl className="grid grid-cols-2 gap-4 text-sm">
          {[
            ["Per minute", machine.usd ? minuteText(machine.usd) : "—"],
            ["Per hour", machine.usd ? `$${(machine.usd * 60).toFixed(2)}` : "—"],
            ["Memory", machine.size?.memoryGb ? `${machine.size.memoryGb} GB` : null],
            ["Processor", machine.note],
          ]
            .filter(([, value]) => value)
            .map(([label, value]) => (
              <div key={label} className="grid">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
        </dl>
      )}
    </div>
  );
}
