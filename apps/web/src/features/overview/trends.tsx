import type { OverviewReport } from "@relayrunner/api-types";
import type { RunnerPlatform } from "@relayrunner/providers";
import { Link } from "@tanstack/react-router";
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Count } from "@/components/count";
import { type Line, LineChart } from "@/components/line-chart";
import { StackedBars, Swatch } from "@/components/stacked-bars";
import { Card } from "@/components/ui/card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useHistoryDrill } from "@/lib/history-link";
import { spanText } from "@/lib/job-times";
import { changeOf, savedOf } from "@/lib/overview";
import { type TimeRange, trendPhrase } from "@/lib/time-range";
import { money } from "@/lib/usage";
import { cn, count, elapsed, exact, percent } from "@/lib/utils";

const PASSED = { key: "passed", label: "Passed", color: "var(--rr-go)" };
const FAILED = { key: "failed", label: "Failed", color: "var(--rr-del)" };
const AGAINST_USUAL = "var(--job-test)";
// Every card's chart area is this tall, so the three cards line up.
const BODY = 184;
const NOTE = 20;
const FIGURES = 48;

/** A headline amount: "$486" from a hundred dollars up, "$42.10" and "$0.074" below. */
function usd(value: number) {
  return value >= 100 ? `$${Math.round(value).toLocaleString("en-US")}` : money(value);
}

/** Share of a whole, with "<1%" for a sliver that would round to nothing. */
const share = (part: number, whole: number) =>
  whole && part > 0 && part / whole < 0.005 ? "<1%" : percent(whole ? part / whole : 0);

// The range's numbers in one strip: how many jobs passed, how fast they ran and started, what they
// cost and what that saved. Each has its change from the range before, green when it got better.
export function Headlines({ report }: { report: OverviewReport }) {
  const { totals, prior } = report;
  const passed = totals.jobs - totals.failed;
  const saved = savedOf(totals);
  return (
    <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border @min-[920px]:grid-cols-5">
      <Headline
        label="Jobs"
        value={<Count value={totals.jobs} />}
        detail={`${share(passed, totals.jobs)} passed, ${count(totals.failed)} failed`}
        change={changeOf(totals.jobs, prior?.jobs)}
      />
      <Headline
        label="Median job time"
        value={spanText(totals.runP50Ms ?? 0)}
        detail={`90th percentile ${spanText(totals.runP90Ms ?? 0)}`}
        change={
          report.jobTime?.overallChangePct == null
            ? null
            : Math.round(report.jobTime.overallChangePct)
        }
        better="down"
      />
      <Headline
        label="Median queue wait"
        value={spanText(totals.waitP50Ms ?? 0)}
        detail={`90th percentile ${spanText(totals.waitP90Ms ?? 0)}`}
        change={changeOf(totals.waitP50Ms, prior?.waitP50Ms)}
        better="down"
      />
      <Headline
        label="CI spend"
        value={usd(totals.cost)}
        detail={`${count(totals.minutes)} billed minutes`}
        change={changeOf(totals.cost, prior?.cost)}
        better="down"
      />
      {saved !== null && (
        <Headline
          label="Saved by routing"
          value={usd(saved)}
          detail={`${share(saved, totals.githubCost!)} less than GitHub-hosted`}
          change={changeOf(saved, prior && savedOf(prior))}
          better="up"
          className="max-[919px]:col-span-2"
        />
      )}
    </div>
  );
}

function Headline({
  label,
  value,
  detail,
  change,
  better,
  className,
}: {
  label: string;
  value: ReactNode;
  detail: string;
  /** The change from the range before, in percent. */
  change: number | null;
  /** Which way is good, to color the change. Without it, the change stays neutral. */
  better?: "up" | "down";
  className?: string;
}) {
  const good = change !== null && change !== 0 && better && change > 0 === (better === "up");
  const bad = change !== null && change !== 0 && better && !good;
  const Icon = change !== null && change > 0 ? ArrowUpIcon : ArrowDownIcon;
  return (
    <div className={cn("grid content-start gap-0.5 bg-card px-4 py-3.5", className)}>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-sm text-muted-foreground">{label}</span>
        {change !== null && (
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-0.5 text-xs font-medium tabular-nums",
              good ? "text-primary" : bad ? "text-run" : "text-muted-foreground",
            )}
          >
            {change !== 0 && <Icon aria-label={change > 0 ? "Up" : "Down"} className="size-3.5" />}
            {Math.abs(change)}%
          </span>
        )}
      </div>
      <div className="text-2xl font-bold tabular-nums">{value}</div>
      <div className="truncate text-sm text-muted-foreground">{detail}</div>
    </div>
  );
}

function TrendCard({
  title,
  to,
  range,
  children,
  footer,
}: {
  title: string;
  to: "/performance" | "/history" | "/usage";
  range: TimeRange;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <Card className="min-w-0 gap-0 py-0">
      <div className="px-4 pt-4">
        <Link
          to={to}
          search={{ range, ...(to === "/history" && { view: "jobs" as const }) }}
          className="group flex items-center justify-between text-sm font-medium text-ink-2 hover:text-foreground"
        >
          <h2>{title}</h2>
          <ChevronRightIcon
            aria-hidden
            className="size-4 text-muted-foreground group-hover:text-foreground"
          />
        </Link>
      </div>
      <div className="mt-3 mb-1 pr-4 [&_.recharts-cartesian-axis-tick-value]:fill-muted-foreground!">
        {children}
      </div>
      <div className="mt-auto flex min-h-[4.25rem] flex-wrap content-center items-center gap-x-4 gap-y-1 border-t border-line-soft px-4 py-3 text-[13px] text-muted-foreground tabular-nums">
        {footer}
      </div>
    </Card>
  );
}

function Key({ color, value, label }: { color?: string; value: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {color && <Swatch color={color} className="size-2" />}
      <span>
        <b className="font-semibold text-foreground">{value}</b> {label}
      </span>
    </span>
  );
}

/** A legend for lines, drawing dashed ones dashed. */
function LineLegend({ lines, className }: { lines: Line[]; className?: string }) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground",
        className,
      )}
    >
      {lines.map((line) => (
        <span key={line.key} className="inline-flex items-center gap-1.5">
          <svg aria-hidden viewBox="0 0 16 2" className="h-0.5 w-3.5 overflow-visible">
            <line
              x1="0"
              y1="1"
              x2="16"
              y2="1"
              stroke={line.color}
              strokeWidth={2}
              strokeDasharray={line.dashed ? "3 3" : undefined}
            />
          </svg>
          {line.label}
        </span>
      ))}
    </div>
  );
}

// Steps for an axis of percent changes: 1, 2, 5, 10, 20, 25, 50, 100.
const PCT_STEPS = [1, 2, 5, 10, 20, 25, 50, 100];
const pctStep = (max: number) => PCT_STEPS.find((s) => s * 3 >= max) ?? Math.ceil(max / 3);
const signedPct = (value: number) =>
  `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(Math.round(value * 10) / 10)}%`;

// Money steps for an axis: 1, 2, 5, 10, 20, 50, ... dollars.
function moneyStep(max: number) {
  for (let scale = 1; ; scale *= 10)
    for (const step of [1, 2, 5]) if (step * scale * 4 >= max) return step * scale;
}
const moneyAxis = (value: number) => (value >= 1000 ? `$${value / 1000}K` : `$${value}`);

/** Each value with every one before it added in. */
function runningTotal(values: (number | null)[]) {
  let total = 0;
  return values.map((value) => (total += value ?? 0));
}

export function Trends({ report, range }: { report: OverviewReport; range: TimeRange }) {
  const { buckets, bucketMs, totals } = report;
  const drill = useHistoryDrill(bucketMs);
  const per = bucketMs > 86_400_000 ? "week" : "day";

  return (
    // Recharts can render the old indexes for a frame when switching to a shorter range.
    <div key={buckets.length} className="grid min-w-0 gap-4 @min-[920px]:grid-cols-3">
      <TrendCard
        title="Jobs"
        to="/history"
        range={range}
        footer={
          <>
            <Key
              color={PASSED.color}
              value={share(totals.jobs - totals.failed, totals.jobs)}
              label="passed"
            />
            <Key color={FAILED.color} value={exact(totals.failed)} label="failed" />
          </>
        }
      >
        <StackedBars
          buckets={buckets.map((b) => ({
            start: b.start,
            values: { passed: b.jobs - b.failed, failed: b.failed },
          }))}
          series={[PASSED, FAILED]}
          bucketMs={bucketMs}
          label={`Jobs each ${per}`}
          segmentGap={0.5}
          format={exact}
          totalText={(total) => `${count(total)} jobs`}
          select={drill}
          height={BODY}
        />
      </TrendCard>
      <JobTimeCard report={report} range={range} />
      <SpendCard report={report} range={range} />
    </div>
  );
}

// Each job against its own median from before the range, added up weighted by run time, so more
// runs of a slow job don't read as jobs getting slower.
function JobTimeCard({ report, range }: { report: OverviewReport; range: TimeRange }) {
  const { buckets, bucketMs, jobTime } = report;
  const per = bucketMs > 86_400_000 ? "week" : "day";
  const line: Line = {
    key: "change",
    label: "Against usual",
    color: AGAINST_USUAL,
    values: jobTime?.points.map((p) => p.changePct) ?? [],
  };
  const worst = jobTime?.biggestSlowdown;
  return (
    <TrendCard
      title="Job time against usual"
      to="/performance"
      range={range}
      footer={
        jobTime ? (
          <>
            <span className="w-full">
              <b className="font-semibold text-foreground">{exact(jobTime.slower)}</b>{" "}
              {jobTime.slower === 1 ? "job" : "jobs"} got slower,{" "}
              <b className="font-semibold text-foreground">{exact(jobTime.faster)}</b> got faster
            </span>
            {worst && (
              <Link
                to="/performance"
                search={{
                  range,
                  repo: worst.repositoryId,
                  workflow: worst.workflow,
                  job: worst.job,
                }}
                title={`Added ${count(worst.addedMinutes)} minutes over the range`}
                className="flex w-full min-w-0 items-baseline gap-1.5 hover:text-foreground"
              >
                <span className="truncate">
                  {worst.repository} · {worst.workflow} › {worst.job}
                </span>
                <span className="shrink-0 font-medium text-run">+{elapsed(worst.addedMs)}</span>
              </Link>
            )}
          </>
        ) : (
          <span>No job times from before this range to compare with.</span>
        )
      }
    >
      <p
        className="truncate pl-4 text-xs text-muted-foreground"
        style={{ height: NOTE }}
        title="Each job's median against its own median from before the range, weighted by run time."
      >
        Each job against its median in {trendPhrase(range)}
      </p>
      {jobTime ? (
        <LineChart
          starts={buckets.map((b) => b.start)}
          bucketMs={bucketMs}
          lines={[line]}
          step={pctStep}
          axis={signedPct}
          format={signedPct}
          label={`Job time against each job's usual time, each ${per}`}
          height={BODY - NOTE}
        />
      ) : (
        <div style={{ height: BODY - NOTE }} />
      )}
    </TrendCard>
  );
}

// Spend as it built up over the range, against the same jobs on GitHub-hosted runners. The gap
// between the lines is what routing saved.
function SpendCard({ report, range }: { report: OverviewReport; range: TimeRange }) {
  const { buckets, bucketMs, totals } = report;
  const saved = savedOf(totals);
  const lines: Line[] = [
    {
      key: "spend",
      label: "Spend",
      color: "var(--primary)",
      values: runningTotal(buckets.map((b) => b.cost)),
    },
  ];
  // Jobs left out of the comparison count at what they cost on both lines.
  if (saved !== null)
    lines.push({
      key: "github",
      label: "On GitHub-hosted",
      color: "var(--rr-idle)",
      dashed: true,
      values: runningTotal(
        buckets.map((b) => b.cost - (b.comparedCost ?? 0) + (b.githubCost ?? b.comparedCost ?? 0)),
      ),
    });
  return (
    <TrendCard
      title="CI spend"
      to="/usage"
      range={range}
      footer={
        <>
          <LineLegend lines={lines} className="text-[13px]" />
          {saved !== null && <Comparison report={report} />}
        </>
      }
    >
      <dl className="grid grid-cols-2 gap-3 pl-4" style={{ height: FIGURES }}>
        <Figure label="Spent" value={usd(totals.cost)} />
        {saved !== null && (
          <Figure
            label="Saved"
            value={usd(saved)}
            detail={`of ${usd(totals.githubCost!)}`}
            className="text-primary"
          />
        )}
      </dl>
      <LineChart
        starts={buckets.map((b) => b.start)}
        bucketMs={bucketMs}
        lines={lines}
        step={moneyStep}
        axis={moneyAxis}
        format={usd}
        label="Spend added up over the range"
        height={BODY - FIGURES}
      />
    </TrendCard>
  );
}

function Figure({
  label,
  value,
  detail,
  className,
}: {
  label: string;
  value: string;
  detail?: string;
  className?: string;
}) {
  return (
    <div className="grid content-start gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="flex items-baseline gap-1.5 tabular-nums">
        <span className={cn("text-lg leading-6 font-semibold", className)}>{value}</span>
        {detail && <span className="text-sm text-muted-foreground">{detail}</span>}
      </dd>
    </div>
  );
}

const SYSTEMS: Record<RunnerPlatform, string> = {
  linux: "Linux x64",
  arm: "Linux Arm",
  windows: "Windows",
  "windows-arm": "Windows Arm",
  macos: "macOS",
};

const SKIPPED = {
  machine: "ran on your own machines",
  gpu: "ran on GPU runners",
  size: "ran on runners larger than GitHub offers",
};

const cents = (value: number) =>
  `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Which jobs the GitHub-hosted line prices, system by system, and which it leaves out.
function Comparison({ report: { comparison, totals } }: { report: OverviewReport }) {
  const { systems, skipped } = comparison;
  const compared = systems.reduce((sum, s) => sum + s.jobs, 0);
  return (
    <Popover>
      <PopoverTrigger className="ml-auto rounded-sm text-[13px] text-muted-foreground underline decoration-dotted underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        By system
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="grid w-[22rem] max-w-[calc(100vw-2rem)] gap-3 text-sm"
        data-testid="spend-comparison"
      >
        <p className="text-muted-foreground">
          Each job is priced at the GitHub-hosted runner with the same system and the fewest vCPUs
          that still has as many as the job's runner.
        </p>
        <table className="w-full text-right tabular-nums">
          <thead className="text-xs text-muted-foreground">
            <tr className="[&_th]:pb-1.5 [&_th]:font-normal">
              <th className="text-left">System</th>
              <th>Jobs</th>
              <th>Spent</th>
              <th>On GitHub</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line-soft border-t border-line-soft">
            {systems.map((s) => (
              <tr key={s.system} className="[&_td]:py-1.5 [&_td]:pl-3">
                <th scope="row" className="py-1.5 text-left font-normal">
                  {SYSTEMS[s.system]}
                </th>
                <td>{exact(s.jobs)}</td>
                <td>{cents(s.cost)}</td>
                <td>{cents(s.githubCost)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t font-medium">
            <tr className="[&_td]:pt-1.5 [&_td]:pl-3">
              <th scope="row" className="pt-1.5 text-left">
                Compared
              </th>
              <td>{exact(compared)}</td>
              <td>{cents(totals.comparedCost ?? 0)}</td>
              <td>{cents(totals.githubCost ?? 0)}</td>
            </tr>
          </tfoot>
        </table>
        {skipped.some((s) => s.jobs > 0) && (
          <div className="grid gap-1 border-t pt-3 text-muted-foreground">
            <p>These jobs are left out and count at what they cost on both lines:</p>
            <ul className="grid gap-0.5">
              {skipped
                .filter((s) => s.jobs > 0)
                .map((s) => (
                  <li key={s.reason} className="tabular-nums">
                    <span className="text-foreground">{exact(s.jobs)}</span> {SKIPPED[s.reason]}
                  </li>
                ))}
            </ul>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
