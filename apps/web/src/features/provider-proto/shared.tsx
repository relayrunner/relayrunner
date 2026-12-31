// Prototype parts for the provider page without tabs (?v=a|b|c). Not for merging as is.
import { providerPlans, runnerPlatform, runnerSize } from "@relayrunner/providers";
import { minuteText } from "@relayrunner/providers/runner-table";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, CheckIcon, CircleDashedIcon, FlaskConicalIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { CodeBlock } from "@/components/code-block";
import { type Cell, layout } from "@/components/machine-prices";
import { type Line, LineChart } from "@/components/line-chart";
import { runnerName } from "@/components/providers";
import { StackedBars } from "@/components/stacked-bars";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import type { SetupStatus } from "@/features/provider/setup";
import { getAllEvaluations, type RecentEvaluation } from "@/lib/evaluations";
import { clock } from "@/lib/job-times";
import { providerInfo } from "@/lib/provider-catalog";
import { getProviderTrends, type ProviderTrends } from "@/lib/provider-trends";
import { getProvidersOverview, type ProviderReport, type reportCatalog } from "@/lib/providers";
import type { TimeRange } from "@/lib/time-range";
import { minutes } from "@/lib/usage";
import { balanceQuery, balanceText, METHOD_LABELS, METHOD_ORDER } from "@/lib/usage-methods";
import { cn } from "@/lib/utils";

export type ProtoProps = {
  report: ReportOf;
  catalog: ReturnType<typeof reportCatalog>;
  range: TimeRange;
  rangePicker: ReactNode;
  /** Nothing ran here in the widest range. */
  fresh: boolean;
  evaluable: boolean;
  manager: boolean;
  status: SetupStatus | undefined;
  stepCount: number;
  keyConnected: boolean;
  os: string;
  reconnect: ReactNode;
  /** Today's Connection tab, for the panel or section it moves to. */
  connection: ReactNode;
  managing: boolean;
  onManage: (open: boolean) => void;
};
type ReportOf = ProviderReport;

export type Used = Cell & { system: string; platform: string };

/** Every machine it sells with the workspace's jobs on each, busiest first, then by system. */
export function machinesOf({ report, catalog }: Pick<ProtoProps, "report" | "catalog">): Used[] {
  const listed: Used[] = catalog.length
    ? layout(report.provider, catalog, report.runners).rows.flatMap((row) =>
        row.cells.map((cell) => ({ ...cell, system: row.name, platform: row.platform as string })),
      )
    : [];
  // Machines jobs ran on that the price list leaves out still count.
  const matched = new Set(
    listed.flatMap((m) => {
      const row = reportRow(report, m);
      return row ? [row.key] : [];
    }),
  );
  const unlisted = report.runners
    .filter((r) => !matched.has(r.key))
    .map((r): Used => {
      const platform = runnerPlatform(report.provider, r.label);
      const name = runnerName(report.provider, r.label);
      return {
        label: r.label,
        name,
        size: runnerSize(report.provider, r.label),
        usd: r.perMinute,
        larger: false,
        note: null,
        jobs: r.jobs,
        platform: platform ?? "linux",
        system: catalog.find((row) => row.platform === platform)?.name ?? name,
      };
    });
  return [...listed, ...unlisted].sort((a, b) => b.jobs - a.jobs);
}

/** The report's row for a machine: the same system and size. */
export function reportRow(report: ReportOf, machine: Used) {
  if (!machine.jobs) return undefined;
  const label = (key: string) => key.slice(key.indexOf(":") + 1);
  return (
    report.runners.find((r) => label(r.key) === machine.label) ??
    report.runners.find((r) => r.jobs === machine.jobs)
  );
}

export const machineTitle = (m: Used) => (m.size ? `${m.size.vcpus} vCPU` : (m.name ?? m.label));

export function priceRange(machines: Used[]) {
  const prices = machines.flatMap((m) => (m.usd ? [m.usd] : []));
  if (!prices.length) return null;
  const [low, high] = [Math.min(...prices), Math.max(...prices)];
  return low === high ? minuteText(low) : `${minuteText(low)} to ${minuteText(high)}`;
}

export function useTrends(provider: string, range: TimeRange) {
  const [trends, setTrends] = useState<ProviderTrends | null>(null);
  useEffect(() => {
    let live = true;
    getProviderTrends(provider, range).then(
      (next) => live && setTrends(next),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [provider, range]);
  return trends;
}

export function useEvaluations(provider: string, on: boolean) {
  const [list, setList] = useState<RecentEvaluation[]>([]);
  useEffect(() => {
    if (!on) return;
    let live = true;
    getAllEvaluations(provider).then(
      (page) => live && setList(page.evaluations),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [provider, on]);
  return list;
}

const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].map(
  (s) => s * 1000,
);
const timeStep = (max: number) => TIME_STEPS.find((s) => s * 4 >= max) ?? Math.ceil(max / 4);
const timeAxis = (ms: number) => (ms < 60_000 ? `${ms / 1000}s` : `${Math.round(ms / 60_000)}m`);
const shareStep = (max: number) => [1, 2, 5, 10, 20, 25, 50].find((s) => s * 4 >= max) ?? 25;

export type Metric = "minutes" | "jobs" | "run" | "wait" | "failures";

/** What the chart draws, where the number that picked it doesn't say. */
export const CHART_TITLES: Record<Metric, string> = {
  minutes: "Billed minutes a day",
  jobs: "Jobs a day",
  run: "Median job time on your busiest machine",
  wait: "Median queue wait on your busiest machine",
  failures: "Runner failures on your busiest machine",
};

/**
 * One metric over the range: bars for amounts, and for times and failures one line, the picked
 * machine's, with the others faint behind it.
 */
export function UsageChart({
  provider,
  range,
  metric,
  trends,
  focus,
  height = 220,
}: {
  provider: string;
  range: TimeRange;
  metric: Metric;
  trends: ProviderTrends | null;
  /** The runner type to draw; the busiest without one. */
  focus?: string;
  height?: number;
}) {
  const { data: overview } = useQuery({
    queryKey: ["proto-minutes", range],
    queryFn: () => getProvidersOverview(range, { chart: "day" }),
    enabled: metric === "minutes",
  });
  const blank = <div style={{ height }} />;
  if (metric === "minutes") {
    if (!overview?.buckets) return blank;
    return (
      <StackedBars
        buckets={overview.buckets.map((b) => ({
          start: b.start,
          values: { all: b.minutes[provider as keyof typeof b.minutes] ?? 0 },
        }))}
        bucketMs={overview.bucketMs}
        series={[{ key: "all", label: "Billed minutes", color: "var(--job-test)" }]}
        format={minutes}
        label="Billed minutes a day"
        height={height}
      />
    );
  }
  if (!trends?.runners.length) return blank;
  const { runners, bucketMs } = trends;
  const points = runners[0]!.points;
  if (metric === "jobs") {
    const shown = focus ? runners.filter((r) => r.key === focus) : runners;
    return (
      <StackedBars
        buckets={points.map((p, i) => ({
          start: p.start,
          values: { all: shown.reduce((n, r) => n + (r.points[i]?.jobs ?? 0), 0) },
        }))}
        bucketMs={bucketMs}
        series={[{ key: "all", label: "Jobs", color: "var(--job-test)" }]}
        format={(n) => n.toLocaleString("en-US")}
        label="Jobs a day"
        height={height}
      />
    );
  }
  const lead = runners.find((r) => r.key === focus) ?? runners[0]!;
  const ordered = [...runners.filter((r) => r !== lead), lead];
  const lines: Line[] = ordered.map((runner) => ({
    key: runner.key,
    label: runnerName(provider, runner.label),
    color:
      runner === lead ? "var(--job-test)" : "color-mix(in oklab, var(--rr-idle) 45%, transparent)",
    values: runner.points.map((p) =>
      metric === "failures"
        ? p.jobs >= 10
          ? (p.runnerFailures / p.jobs) * 100
          : null
        : (p[metric]?.p50 ?? null),
    ),
  }));
  const failures = metric === "failures";
  return (
    <LineChart
      starts={points.map((p) => p.start)}
      bucketMs={bucketMs}
      lines={focus ? lines.slice(-1) : lines}
      step={failures ? shareStep : timeStep}
      ceiling={failures ? 100 : undefined}
      axis={failures ? (v) => `${v}%` : timeAxis}
      format={failures ? (v) => `${v.toFixed(1)}%` : clock}
      label="By runner type"
      height={height}
      bridge={!failures}
    />
  );
}

export function EvaluateButton({ provider }: { provider: string }) {
  return (
    <Button asChild variant="outline" className="shrink-0">
      <Link to="/providers/$provider/evaluate" params={{ provider }}>
        <FlaskConicalIcon />
        Evaluate
      </Link>
    </Button>
  );
}

/** Its dashboard and docs, as quiet links. */
export function Links({ provider, className }: { provider: string; className?: string }) {
  const info = providerInfo(provider);
  const plans = providerPlans(provider);
  const links = [
    ["Dashboard", info.dashboardUrl],
    ["Docs", info.docsUrl],
    ["Pricing", plans?.source],
  ].filter((l): l is [string, string] => !!l[1]);
  return (
    <div className={cn("flex flex-wrap gap-x-4 gap-y-1 text-sm", className)}>
      {links.map(([label, href]) => (
        <a
          key={label}
          href={href}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
        >
          {label}
          <ArrowUpRightIcon aria-hidden className="size-3.5" />
        </a>
      ))}
    </div>
  );
}

export type Fact = {
  key: string;
  label: string;
  value: string;
  done: boolean;
  action: ReactNode;
};

/**
 * Each way to pay for it, then its place in the Router: what's set up, and the one thing to press
 * where it isn't.
 */
export function useFacts({
  report,
  status,
  stepCount,
  keyConnected,
  manager,
  onManage,
}: ProtoProps): Fact[] {
  const info = providerInfo(report.provider);
  const on = METHOD_ORDER.filter((m) => info.methods[m] === true);
  const { data: balance } = useQuery({
    ...balanceQuery,
    enabled: manager && on.includes("balance"),
  });
  if (!status) return [];
  const connectUrl = providerPlans(report.provider)?.connectUrl;
  const link = "text-go hover:text-go-hover";
  const facts = on.map((method): Fact => {
    const base = { key: method, label: METHOD_LABELS[method].label };
    if (method === "subscription") {
      const done = status.app === true;
      return {
        ...base,
        done,
        value: done ? "Connected" : "Not connected",
        action:
          !done && connectUrl ? (
            <a href={connectUrl} target="_blank" rel="noreferrer" className={link}>
              Connect
            </a>
          ) : null,
      };
    }
    if (method === "byok")
      return {
        ...base,
        done: keyConnected,
        value: keyConnected ? "Connected" : "No key",
        action: keyConnected ? null : (
          <button type="button" className={link} onClick={() => onManage(true)}>
            Add key
          </button>
        ),
      };
    const micros = balance?.balanceMicros ?? 0;
    return {
      ...base,
      done: micros > 0,
      value: balance ? balanceText(balance.balanceMicros) : "—",
      action:
        micros > 0 ? null : (
          <Link to="/billing" className={link}>
            Add funds
          </Link>
        ),
    };
  });
  const first = status.steps[0];
  const spend = first && "spendLimit" in first.step ? first.step.spendLimit : null;
  facts.push({
    key: "router",
    label: "Router",
    done: !!first,
    value: first
      ? `Step ${first.position} of ${stepCount}${spend ? `, up to $${spend.usd} a month` : ""}`
      : "Not in your order",
    action: first ? null : (
      <Link to="/router" className={link}>
        Add
      </Link>
    ),
  });
  return facts;
}

export function Mark({ done }: { done: boolean }) {
  return done ? (
    <CheckIcon aria-label="Set up" className="size-4 shrink-0 text-go" />
  ) : (
    <CircleDashedIcon aria-label="Not set up" className="size-4 shrink-0 text-muted-foreground" />
  );
}

/** Today's Connection tab in a panel from the right, its settings stacked to fit. */
export function ManagePanel({ report, connection, managing, onManage }: ProtoProps) {
  return (
    <Sheet open={managing} onOpenChange={onManage}>
      <SheetContent aria-describedby={undefined} className="sm:max-w-xl">
        <div className="grid gap-4 p-6">
          <SheetTitle>{providerInfo(report.provider).name} connection</SheetTitle>
          <div className="[&_section]:md:grid-cols-1">{connection}</div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

const relayYaml = (os: string) =>
  [
    "jobs:",
    "  relay:",
    "    uses: relayrunner/actions/.github/workflows/relay.yml@v1",
    "    with:",
    `      os: ${os}`,
    "",
    "  test:",
    "    needs: relay",
    "    runs-on: ${{ needs.relay.outputs.runner }}",
  ].join("\n");

/** For a provider no job has used: a way to pay, a place in the Router, a relay job. */
export function SetupSteps(props: ProtoProps & { wide?: boolean }) {
  const { report, status, os, manager, onManage, wide } = props;
  const facts = useFacts(props);
  const { name } = providerInfo(report.provider);
  if (!status) return null;
  const ways = facts.filter((f) => f.key !== "router");
  const paid = ways.filter((f) => f.done);
  const router = facts.find((f) => f.key === "router")!;
  const connectUrl = providerPlans(report.provider)?.connectUrl;
  const steps = [
    {
      title: paid.length ? `${name} is connected` : `Connect ${name}`,
      done: paid.length > 0,
      body: paid.length ? (
        <p className="text-muted-foreground">
          {paid.map((f) => (f.key === "balance" ? `${f.value} balance` : f.label)).join(" and ")}
        </p>
      ) : manager ? (
        connectUrl ? (
          <Button asChild size="sm" className="w-fit">
            <a href={connectUrl} target="_blank" rel="noreferrer">
              Connect
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </a>
          </Button>
        ) : (
          <Button size="sm" className="w-fit" onClick={() => onManage(true)}>
            Connect
          </Button>
        )
      ) : null,
    },
    {
      title: router.done ? "In your runner order" : "Add it to your runner order",
      done: router.done,
      body: router.done ? (
        <p className="text-muted-foreground">{router.value}</p>
      ) : (
        <Button asChild size="sm" variant={paid.length ? "default" : "outline"} className="w-fit">
          <Link to="/router">Open Router</Link>
        </Button>
      ),
    },
    {
      title: "Put a relay job in front of a job",
      done: false,
      body: <CodeBlock code={relayYaml(os)} lang="yaml" wrap fontSize={12} />,
    },
  ];
  return (
    <ol
      className={cn(
        "grid text-sm",
        wide
          ? "gap-6 @min-[56rem]/provider:grid-cols-[1fr_1fr_1.7fr]"
          : "divide-y rounded-xl border bg-card",
      )}
    >
      {steps.map((step) => (
        <li key={step.title} className={cn("flex min-w-0 gap-3", !wide && "p-4")}>
          <span className="mt-0.5">
            <Mark done={step.done} />
          </span>
          <div className="grid min-w-0 flex-1 content-start gap-2.5">
            <span className="font-medium">{step.title}</span>
            {step.body}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** "17% less" than the workflow took before, with the direction coloured. */
export function Change({ now, before }: { now: number | null; before: number | null }) {
  if (now === null || !before) return <span className="text-muted-foreground">—</span>;
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return <span className="text-muted-foreground">Same</span>;
  return (
    <span className={pct < 0 ? "text-go" : "text-run"}>
      {Math.abs(pct)}% {pct < 0 ? "less" : "more"}
    </span>
  );
}
