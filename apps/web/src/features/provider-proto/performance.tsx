// Prototype: how a provider's runners did on RunnersBench, beside GitHub's.
import { useState } from "react";
import { LineChart } from "@/components/line-chart";
import { OptionPicker } from "@/components/range-picker";
import { providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";
import {
  benchmark,
  costText,
  DAYS,
  type MetricKey,
  type Platform,
  type Result,
  scoreText,
  systemsOf,
} from "./bench";

const SECONDS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
const DOLLARS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1];
const stepOf = (list: number[]) => (max: number) => list.find((s) => s * 4 >= max) ?? max / 4;
const axis = (s: number) => (s < 60 ? `${s}s` : `${+(s / 60).toFixed(1)}m`);

export function usePlatform(provider: string) {
  const systems = systemsOf(provider);
  const [picked, pick] = useState<Platform | null>(null);
  return { systems, platform: picked ?? systems[0]?.value ?? "x64", pick };
}

export function SystemPicker({ systems, platform, pick }: ReturnType<typeof usePlatform>) {
  if (systems.length < 2) return null;
  return <OptionPicker label="System" options={systems} value={platform} onChange={pick} />;
}

const cpuText = (cpu: string) =>
  cpu
    .replace(/\(R\)|\(TM\)|\(Virtual\)|Processor|\d+-Core|CPU.*$/g, "")
    .replace(/\s+/g, " ")
    .trim();

function Source({ provider, platform }: { provider: string; platform: Platform }) {
  const { runner } = benchmark(provider, platform);
  const facts = [
    `${runner.vcpus} vCPU`,
    `${runner.memory} GB`,
    runner.cpu !== "-" && cpuText(runner.cpu),
    runner.location,
  ].filter(Boolean);
  return (
    <div className="flex flex-wrap justify-between gap-x-6 gap-y-1 border-t px-4 py-3 text-xs text-muted-foreground">
      <span>{facts.join(" · ")}</span>
      <a
        href="https://runnersbench.com"
        target="_blank"
        rel="noreferrer"
        className="hover:text-foreground"
      >
        Median of daily runs, RunnersBench, Jan 2 ↗
      </a>
    </div>
  );
}

const better = (r: Result) => r.score >= 1.05;
const TILES: MetricKey[] = ["ci_job", "ci_cost", "docker_cached", "cache_restore", "redis_build"];

/** Numbers that each pick their chart, the same card as Your usage. */
export function TrendCard({ provider, platform }: { provider: string; platform: Platform }) {
  const { results } = benchmark(provider, platform);
  const shown = TILES.flatMap((key) => results.filter((r) => r.key === key));
  const [picked, pick] = useState<MetricKey>("ci_job");
  const active = shown.find((r) => r.key === picked) ?? shown[0]!;
  const usd = active.key === "ci_cost";
  // Some tests joined later, so the chart starts at the first day this one ran.
  const from = active.line.findIndex((value) => value !== null);
  const { name } = providerInfo(provider);
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div
        className="grid grid-cols-2 border-b @min-[40rem]/provider:grid-cols-(--cols)"
        style={{ "--cols": `repeat(${shown.length}, minmax(0, 1fr))` } as React.CSSProperties}
      >
        {shown.map((r) => {
          const on = r === active;
          const [number, word] = scoreText(r);
          return (
            <button
              key={r.key}
              type="button"
              aria-pressed={on}
              onClick={() => pick(r.key)}
              className={cn(
                "grid content-start gap-0.5 border-b-2 px-4 py-3 text-left transition-colors",
                shown.length % 2 && "last:max-[40rem]:col-span-2",
                on ? "border-foreground" : "border-transparent hover:bg-raised-2/50",
              )}
            >
              <span className="text-xs text-muted-foreground">{r.label}</span>
              <span className="text-xl font-semibold whitespace-nowrap tabular-nums">
                {number}{" "}
                <span
                  className={cn(
                    "text-sm font-medium",
                    better(r) ? "text-go" : "text-muted-foreground",
                  )}
                >
                  {word}
                </span>
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {r.text(r.ours)} vs {r.text(r.github)}
              </span>
            </button>
          );
        })}
      </div>
      <div className="grid gap-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 text-xs text-muted-foreground">
          <h3>{active.title}</h3>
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
          starts={DAYS.slice(from)}
          bucketMs={86_400_000}
          lines={[
            {
              key: "github",
              label: "GitHub",
              color: "var(--rr-ink-2)",
              values: active.githubLine.slice(from),
              dashed: true,
            },
            {
              key: provider,
              label: name,
              color: "var(--job-test)",
              values: active.line.slice(from),
            },
          ]}
          step={stepOf(usd ? DOLLARS : SECONDS)}
          axis={usd ? (v) => `$${+v.toFixed(3)}` : axis}
          format={usd ? costText : active.text}
          label={`${active.title}, a day`}
          height={220}
        />
      </div>
      <Source provider={provider} platform={platform} />
    </div>
  );
}
