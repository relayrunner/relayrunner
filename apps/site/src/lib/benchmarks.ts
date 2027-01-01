import bench from "../data/runnersbench.json";
import type { IntegrationId } from "./integrations";

export const BENCH_AS_OF = new Date(bench.asOf).toLocaleDateString("en-US", {
  dateStyle: "long",
  timeZone: "UTC",
});
export const BENCH_URL = bench.source;

type Platform = "x64" | "arm64" | "macos";
type Runner = (typeof bench.runners)[number];
const runnerOf = (id: IntegrationId, platform: Platform) =>
  bench.runners.find((runner) => runner.provider === id && runner.platform === platform);

const WORKLOADS = {
  ci: ["x64", "ci_job", "CI total"],
  arm: ["arm64", "ci_job", "CI total · Arm"],
  mac: ["macos", "ci_job", "CI total · macOS"],
  compile: ["x64", "redis_build", "Compile Redis"],
  macCompile: ["macos", "redis_build", "Compile Redis · macOS"],
  docker: ["x64", "docker_build", "Docker build, cold cache"],
  cached: ["x64", "docker_cached", "Docker rebuild, cached"],
  cache: ["x64", "cache_restore", "Restore 1 GB cache"],
  install: ["x64", "apt_install", "Package install"],
  disk: ["x64", "fsync", "Disk syncs"],
  write: ["x64", "seq_write", "Sequential write"],
} as const;

type Workload = keyof typeof WORKLOADS;
const platforms = { x64: "Linux x64", arm64: "Linux Arm", macos: "macOS" };

function ciCost(ours: Runner, github: Runner) {
  const a = ours.medians.ci_cost;
  const b = github.medians.ci_cost;
  if (!a || !b) return "";
  const note = ours.provider === "runs-on" ? " (AWS only, excludes license)" : "";
  return ` · $${a.toFixed(4)} vs $${b.toFixed(4)} per CI run${note}`;
}

/** Compare a single profile with GitHub on the same platform. Only throughput is higher-is-better. */
function compare(id: IntegrationId, key: Workload | "cost") {
  if (id === "github") return;
  const [platform, metric] = key === "cost" ? (["x64", "ci_cost"] as const) : WORKLOADS[key];
  const ours = runnerOf(id, platform);
  const baseline = runnerOf("github", platform);
  if (!ours || !baseline) return;
  const provider = ours.medians[metric];
  const github = baseline.medians[metric];
  if (!provider || !github) return;
  const higher = metric === "fsync" || metric === "seq_write";
  const score = higher ? provider / github : github / provider;
  return { ours, baseline, provider, github, higher, score };
}

export function benchmarkScore(id: IntegrationId, key: Workload | "cost") {
  return compare(id, key)?.score;
}

/** The measurements behind a provider's highlights, including workloads where GitHub was faster. */
export function benchRows(id: IntegrationId) {
  return (Object.keys(WORKLOADS) as Workload[]).flatMap((key) => {
    const result = compare(id, key);
    if (!result) return [];
    const { ours, baseline, provider, github, higher, score } = result;
    const [platform, metric, label] = WORKLOADS[key];
    const cores =
      ours.vcpus === baseline.vcpus
        ? `${ours.vcpus} vCPU each`
        : `${ours.vcpus} vs ${baseline.vcpus} vCPU`;
    const cost = metric === "ci_job" ? ciCost(ours, baseline) : "";
    return [
      {
        key,
        label,
        tag: `${platforms[platform]} · ${cores} · ${ours.label}${cost}`,
        provider,
        github,
        unit: key === "disk" ? "syncs/s" : key === "write" ? "MB/s" : "s",
        higher,
        ratio: Math.max(score, 1 / score),
        better: score > 1,
      },
    ];
  });
}

export type BenchRow = ReturnType<typeof benchRows>[number];
