// Build speed from RunnersBench (https://runnersbench.com), compared with GitHub's own runner, for the
// Speed column of the /integrations table. scripts/runnersbench.mjs refreshes the snapshot.
import { PROVIDERS } from "@relayrunner/providers";
import snapshot from "../data/runnersbench.json";
import type { SpeedCell } from "./speed-cell";

/** The table platforms RunnersBench measures. It has no Windows runners. */
export type BenchPlatform = "linux" | "arm" | "macos";

interface BenchRunner {
  label: string;
  vcpus: number;
  seconds: number;
  /** GitHub's Redis build time over this runner's, so 2.6 means it built 2.6 times as fast. */
  speed: number;
}

const runners = snapshot.runners as Record<string, Partial<Record<BenchPlatform, BenchRunner>>>;
export const BENCH_BASELINE = snapshot.baseline as Record<BenchPlatform, number>;

export const BENCH_URL = "https://runnersbench.com";
export const BENCH_AS_OF = new Date(snapshot.measuredAt).toLocaleDateString("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** RunnersBench's Redis build leaderboard for a platform. */
export function benchLeaderboard(platform: BenchPlatform): string {
  const tab = { linux: "x64", arm: "arm64", macos: "macos" }[platform];
  return `${BENCH_URL}/?pick=redis_build#${tab}`;
}

// The fastest runner we list on each platform fills its bar; every other bar is a share of it.
const fastest: Record<string, number> = {};
for (const [id, platforms] of Object.entries(runners)) {
  if (!(id in PROVIDERS)) continue;
  for (const [platform, runner] of Object.entries(platforms)) {
    fastest[platform] = Math.max(fastest[platform] ?? 0, runner.speed);
  }
}

function speedCell(id: string, platform: BenchPlatform, runner: BenchRunner): SpeedCell {
  const { speed } = runner;
  const word =
    id === "github" ? "baseline" : speed >= 1.05 ? "faster" : speed <= 0.95 ? "slower" : "same";
  const max = fastest[platform]!;
  return {
    speed,
    fill: speed / max,
    base: 1 / max,
    text: `${speed.toFixed(1)}×`,
    word,
    title: `${runner.label} (${runner.vcpus} vCPU) built Redis in ${runner.seconds} s. GitHub's runner took ${BENCH_BASELINE[platform]} s.`,
  };
}

/** A provider's speed on each platform RunnersBench measured it on. */
export function speedCells(id: string): Partial<Record<BenchPlatform, SpeedCell>> {
  return Object.fromEntries(
    Object.entries(runners[id] ?? {}).map(([platform, runner]) => [
      platform,
      speedCell(id, platform as BenchPlatform, runner),
    ]),
  );
}
