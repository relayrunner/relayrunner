// pnpm --dir apps/web refresh:benchmarks
// Each provider's RunnersBench results, a day at a time, for its page before any job has run there.
// The page compares medians across the days, because one day's run can catch a slow machine.
import { writeFile } from "node:fs/promises";
import { comparableRunners, fetchBench, SOURCE } from "../../../scripts/runnersbench.mjs";

const DAYS = 30;
const METRICS = ["ci_job", "ci_cost", "docker_cached", "cache_restore", "redis_build"];
// Macs run no Docker builds there.
const metricsOn = (platform) =>
  platform === "macos" ? METRICS.filter((key) => key !== "docker_cached") : METRICS;

const [data, history] = await Promise.all([fetchBench("data.json"), fetchBench("history.json")]);
const { runners, skipped } = comparableRunners(data.runners);
const asOf = new Date(data.generated_at).toISOString().slice(0, 10);

const runs = runners.flatMap((runner) => history.runners[runner.label] ?? []);
const first = Math.max(
  Date.parse(asOf) - (DAYS - 1) * 86_400_000,
  Math.min(...runs.map((run) => Date.parse(run.at.slice(0, 10)))),
);
const days = [];
for (let at = first; at <= Date.parse(asOf); at += 86_400_000)
  days.push(new Date(at).toISOString().slice(0, 10));

const rows = runners.map((runner) => {
  const series = {};
  for (const key of metricsOn(runner.platform)) {
    const byDay = new Map();
    for (const { at, values } of history.runners[runner.label] ?? []) {
      const value = values[key];
      if (value == null) continue;
      if (!(Number.isFinite(value) && value > 0))
        throw new Error(`Invalid ${key} for ${runner.label}`);
      byDay.set(at.slice(0, 10), Number(value.toPrecision(4)));
    }
    const line = days.map((day) => byDay.get(day) ?? null);
    if (line.some((value) => value !== null)) series[key] = line;
  }
  return {
    provider: runner.provider,
    platform: runner.platform,
    vcpus: runner.vcpus,
    cpu: runner.cpu_models[0] === "-" ? null : runner.cpu_models[0],
    location: runner.location || null,
    // Its price leaves out a plan's fee or another cost.
    costLeavesOutFees: !!runner.pricing_caveat,
    series,
  };
});

// A line a runner, so a refresh reads as a list of them.
await writeFile(
  new URL("../src/features/provider/benchmarks.json", import.meta.url),
  `{
  "source": ${JSON.stringify(SOURCE)},
  "asOf": ${JSON.stringify(asOf)},
  "days": ${JSON.stringify(days)},
  "runners": [
${rows.map((row) => `    ${JSON.stringify(row)}`).join(",\n")}
  ]
}
`,
);
console.log(
  `Saved ${rows.length} runners, ${days[0]} to ${asOf}. Outside the catalog: ${skipped.join(", ")}`,
);
