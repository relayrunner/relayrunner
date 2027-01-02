// Prototype: RunnersBench's daily runs for a provider and GitHub on the same system.
import data from "./bench.json";

export type Platform = "x64" | "arm64" | "macos";
type Series = Partial<Record<string, (number | null)[]>>;
export type Runner = {
  provider: string;
  platform: Platform;
  label: string;
  vcpus: number;
  memory: number;
  cpu: string;
  location: string;
  series: Series;
};
const RUNNERS = data.runners as Runner[];
export const DAYS = data.days.map((day) => Date.parse(`${day}T00:00:00Z`));
export const SYSTEMS: { value: Platform; label: string }[] = [
  { value: "x64", label: "Linux x64" },
  { value: "arm64", label: "Linux Arm" },
  { value: "macos", label: "macOS" },
];

export const METRICS = [
  {
    key: "ci_job",
    label: "CI run",
    title: "Full CI run: build, lint, type check, tests and Docker",
  },
  { key: "ci_cost", label: "Cost per run", title: "List price of a full CI run", usd: true },
  { key: "docker_cached", label: "Docker rebuild", title: "Docker build with a warm cache" },
  { key: "docker_build", label: "Docker build", title: "Docker build with an empty cache" },
  { key: "cache_restore", label: "Cache restore", title: "Restore a 1 GB cache" },
  { key: "redis_build", label: "Compile", title: "Compile Redis" },
  { key: "zod_test", label: "Unit tests", title: "Zod's test suite" },
  { key: "apt_install", label: "Package install", title: "Install packages with apt" },
] as const;
export type MetricKey = (typeof METRICS)[number]["key"];

const values = (r: Runner | undefined, key: string) =>
  (r?.series[key] ?? []).filter((v): v is number => v !== null);
function median(list: number[]) {
  const s = [...list].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export const timeText = (s: number) =>
  s < 10
    ? `${s.toFixed(1)}s`
    : s < 60
      ? `${Math.round(s)}s`
      : `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, "0")}`;
export const costText = (usd: number) => `$${usd.toFixed(usd < 0.01 ? 4 : 3)}`;

export type Result = (typeof METRICS)[number] & {
  ours: number;
  github: number;
  /** How many times faster or cheaper than GitHub; under 1 is worse. */
  score: number;
  text: (value: number) => string;
  line: (number | null)[];
  githubLine: (number | null)[];
  range: [number, number];
  githubRange: [number, number];
};

export const systemsOf = (provider: string) =>
  provider === "github"
    ? []
    : SYSTEMS.filter(({ value }) =>
        RUNNERS.some((r) => r.provider === provider && r.platform === value),
      );

export function benchmark(provider: string, platform: Platform) {
  const find = (id: string) => RUNNERS.find((r) => r.provider === id && r.platform === platform);
  const runner = find(provider)!;
  const github = find("github")!;
  const results = METRICS.flatMap((metric): Result[] => {
    const a = values(runner, metric.key);
    const b = values(github, metric.key);
    if (a.length < 3 || b.length < 3) return [];
    const [ours, theirs] = [median(a), median(b)];
    return [
      {
        ...metric,
        ours,
        github: theirs,
        score: theirs / ours,
        text: "usd" in metric ? costText : timeText,
        line: runner.series[metric.key]!,
        githubLine: github.series[metric.key]!,
        range: [Math.min(...a), Math.max(...a)],
        githubRange: [Math.min(...b), Math.max(...b)],
      },
    ];
  });
  return { runner, github, results };
}

/** "2.1× faster", "1.3× slower" or "Same as GitHub". */
export function scoreText({ score, key }: Result): [string, string] {
  const cost = key === "ci_cost";
  const ratio = Math.max(score, 1 / score);
  const number = `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}×`;
  if (ratio < 1.05) return ["Same", "as GitHub"];
  if (score > 1) return [number, cost ? "cheaper" : "faster"];
  return [number, cost ? "more" : "slower"];
}
