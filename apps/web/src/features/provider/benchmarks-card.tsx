// A provider's RunnersBench results beside GitHub's, where its page shows your usage once jobs run
// there: the numbers, and the picked one a day at a time.
import { ArrowUpRightIcon } from "lucide-react";
import { type CSSProperties, useState } from "react";
import { LineChart } from "@/components/line-chart";
import { OptionPicker } from "@/components/range-picker";
import { scoreText } from "@/lib/benchmark-score";
import { providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";
import type { BenchmarkMetric, ProviderBenchmarks, SystemBenchmarks } from "./benchmarks";

const SYSTEMS: Record<SystemBenchmarks["platform"], string> = {
  x64: "Linux x64",
  arm64: "Linux Arm",
  macos: "macOS",
};

const METRICS: Record<BenchmarkMetric, { label: string; title: string }> = {
  ci_job: { label: "CI run", title: "Full CI run: build, lint, type check, tests and Docker" },
  ci_cost: { label: "Cost per run", title: "List price of a full CI run" },
  docker_cached: { label: "Docker rebuild", title: "Docker build with a warm cache" },
  cache_restore: { label: "Cache restore", title: "Restore a 1 GB cache" },
  redis_build: { label: "Compile", title: "Compile Redis" },
};

/** What the chart says it measured. Macs skip two parts of the full run. */
function titleOf(metric: BenchmarkMetric, { platform, costLeavesOutFees }: SystemBenchmarks) {
  if (metric === "ci_job" && platform === "macos") return "Full CI run: build, lint and tests";
  const { title } = METRICS[metric];
  return metric === "ci_cost" && costLeavesOutFees ? `${title}, without plan fees` : title;
}

const SECONDS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
const DOLLARS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1];
const stepOf = (steps: number[]) => (max: number) => steps.find((s) => s * 4 >= max) ?? max / 4;

function timeText(seconds: number) {
  if (seconds < 9.95) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s`;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
const TIME = {
  text: timeText,
  axis: (s: number) => (s < 60 ? `${+s.toFixed(1)}s` : `${+(s / 60).toFixed(1)}m`),
  step: stepOf(SECONDS),
};
const COST = {
  text: (usd: number) => `$${usd.toFixed(usd < 0.01 ? 4 : 3)}`,
  axis: (usd: number) => `$${+usd.toFixed(3)}`,
  step: stepOf(DOLLARS),
};
const formatOf = (metric: BenchmarkMetric) => (metric === "ci_cost" ? COST : TIME);

const cpuText = (cpu: string) =>
  cpu
    .replace(/\(R\)|\(TM\)|\(Virtual\)|Processor|\d+-Core|CPU.*$/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** The system the card shows, and the picker for its heading when there's more than one. */
export function useBenchmarkSystem(benchmarks: ProviderBenchmarks | null) {
  const systems = benchmarks?.systems ?? [];
  const [picked, pick] = useState<SystemBenchmarks["platform"]>();
  const system = systems.find(({ platform }) => platform === picked) ?? systems[0];
  return {
    system,
    picker: system && systems.length > 1 && (
      <OptionPicker
        label="System"
        options={systems.map(({ platform }) => ({ value: platform, label: SYSTEMS[platform] }))}
        value={system.platform}
        onChange={pick}
      />
    ),
  };
}

export function BenchmarksCard({
  provider,
  system,
  source,
  asOf,
}: { provider: string; system: SystemBenchmarks } & Pick<ProviderBenchmarks, "source" | "asOf">) {
  const { results, vcpus, cpu, location } = system;
  const [picked, pick] = useState<BenchmarkMetric>("ci_job");
  const active = results.find(({ metric }) => metric === picked) ?? results[0]!;
  const { text, axis, step } = formatOf(active.metric);
  const title = titleOf(active.metric, system);
  const { name } = providerInfo(provider);
  const date = new Date(asOf).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div
        className="grid grid-cols-2 border-b @min-[40rem]/provider:grid-cols-(--cols)"
        style={{ "--cols": `repeat(${results.length}, minmax(0, 1fr))` } as CSSProperties}
      >
        {results.map(({ metric, ours, github }) => {
          const on = metric === active.metric;
          const format = formatOf(metric);
          const score = scoreText(github / ours, metric === "ci_cost");
          return (
            <button
              key={metric}
              type="button"
              aria-pressed={on}
              onClick={() => pick(metric)}
              className={cn(
                "grid content-start gap-0.5 border-b-2 px-4 py-3 text-left transition-colors",
                on ? "border-foreground" : "border-transparent hover:bg-raised-2/50",
              )}
            >
              <span className="text-xs text-muted-foreground">{METRICS[metric].label}</span>
              <span className="text-xl font-semibold whitespace-nowrap tabular-nums">
                {score.number}{" "}
                <span
                  className={cn(
                    "text-sm font-medium",
                    score.better ? "text-go" : "text-muted-foreground",
                  )}
                >
                  {score.word}
                </span>
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {format.text(ours)} vs {format.text(github)}
              </span>
            </button>
          );
        })}
      </div>
      <div className="grid gap-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 text-xs text-muted-foreground">
          <h3>{title}</h3>
          <div className="flex gap-4">
            <span className="flex items-center gap-1.5">
              <i className="h-0.5 w-3.5 rounded bg-(--job-test)" />
              {name}
            </span>
            <span className="flex items-center gap-1.5">
              <i className="w-3.5 border-t-2 border-dashed border-(--rr-ink-2)" />
              GitHub
            </span>
          </div>
        </div>
        <LineChart
          starts={active.starts}
          bucketMs={86_400_000}
          lines={[
            {
              key: "github",
              label: "GitHub",
              color: "var(--rr-ink-2)",
              values: active.githubLine,
              dashed: true,
            },
            { key: provider, label: name, color: "var(--job-test)", values: active.line },
          ]}
          step={step}
          axis={axis}
          format={text}
          label={`${title}, a day`}
          height={220}
        />
      </div>
      <div className="flex flex-wrap justify-between gap-x-6 gap-y-1 border-t px-4 py-3 text-xs text-muted-foreground">
        <span>{[`${vcpus} vCPU`, cpu && cpuText(cpu), location].filter(Boolean).join(" · ")}</span>
        <a
          href={source}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 hover:text-foreground"
        >
          Median of daily runs, RunnersBench, {date}
          <ArrowUpRightIcon aria-hidden className="size-3" />
        </a>
      </div>
    </div>
  );
}
