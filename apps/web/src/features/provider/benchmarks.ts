// How a provider's runners did on RunnersBench beside GitHub's, for its page before any job has run
// there. Import it on demand: it brings every provider's results with it. Refresh them with
// `pnpm --dir apps/web refresh:benchmarks`.
import data from "./benchmarks.json";

export type BenchmarkMetric =
  | "ci_job"
  | "ci_cost"
  | "docker_cached"
  | "cache_restore"
  | "redis_build";

type Platform = "x64" | "arm64" | "macos";
type Line = (number | null)[];
type Runner = {
  provider: string;
  platform: Platform;
  vcpus: number;
  cpu: string | null;
  location: string | null;
  costLeavesOutFees: boolean;
  series: Partial<Record<BenchmarkMetric, Line>>;
};

export type BenchmarkResult = {
  metric: BenchmarkMetric;
  /** Medians of the daily runs: seconds, or dollars for `ci_cost`. */
  ours: number;
  github: number;
  /** A value a day, null on a day without a run, from the first day this one ran. */
  starts: number[];
  line: Line;
  githubLine: Line;
};

export type SystemBenchmarks = Omit<Runner, "provider" | "series"> & { results: BenchmarkResult[] };

export type ProviderBenchmarks = { source: string; asOf: string; systems: SystemBenchmarks[] };

const PLATFORMS: Platform[] = ["x64", "arm64", "macos"];
const METRICS: BenchmarkMetric[] = [
  "ci_job",
  "ci_cost",
  "docker_cached",
  "cache_restore",
  "redis_build",
];
// Fewer runs than this say more about one day than about the runner.
const MIN_RUNS = 3;

const RUNNERS = data.runners as Runner[];
const STARTS = data.days.map((day) => Date.parse(day));

function median(line: Line = []) {
  const values = line.filter((value) => value !== null).sort((a, b) => a - b);
  if (values.length < MIN_RUNS) return null;
  const mid = values.length >> 1;
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

/** Null when RunnersBench hasn't measured it, and for GitHub, which the others are compared with. */
export function providerBenchmarks(provider: string): ProviderBenchmarks | null {
  if (provider === "github") return null;
  const systems = PLATFORMS.flatMap((platform): SystemBenchmarks[] => {
    const on = (id: string) => RUNNERS.find((r) => r.provider === id && r.platform === platform);
    const runner = on(provider);
    const github = on("github");
    if (!runner || !github) return [];
    const results = METRICS.flatMap((metric): BenchmarkResult[] => {
      const line = runner.series[metric];
      const githubLine = github.series[metric];
      const ours = median(line);
      const theirs = median(githubLine);
      if (!line || !githubLine || ours === null || theirs === null) return [];
      const from = line.findIndex((value) => value !== null);
      return [
        {
          metric,
          ours,
          github: theirs,
          starts: STARTS.slice(from),
          line: line.slice(from),
          githubLine: githubLine.slice(from),
        },
      ];
    });
    if (!results.length) return [];
    const { vcpus, cpu, location, costLeavesOutFees } = runner;
    return [{ platform, vcpus, cpu, location, costLeavesOutFees, results }];
  });
  return systems.length ? { source: data.source, asOf: data.asOf, systems } : null;
}
