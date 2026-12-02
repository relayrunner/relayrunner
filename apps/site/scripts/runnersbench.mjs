// Refreshes src/data/runnersbench.json, the build speeds the /integrations table compares with GitHub's,
// from RunnersBench's published results (https://runnersbench.com). Run `pnpm runnersbench` in apps/site.
import { writeFile } from "node:fs/promises";

const SOURCE = "https://raw.githubusercontent.com/lockyer-labs/runnersbench/gh-pages/data.json";
// RunnersBench's platforms, by the platform ids the table uses. It has no Windows runners.
const PLATFORMS = { x64: "linux", arm64: "arm", macos: "macos" };

const data = await (await fetch(SOURCE)).json();
const baseline = {};
for (const runner of data.runners) {
  if (runner.provider === "github")
    baseline[PLATFORMS[runner.platform]] = runner.medians.redis_build;
}

const runners = {};
for (const runner of data.runners) {
  const platform = PLATFORMS[runner.platform];
  const seconds = runner.medians.redis_build;
  if (!platform || !seconds || !baseline[platform]) continue;
  runners[runner.provider] ??= {};
  runners[runner.provider][platform] = {
    label: runner.label,
    vcpus: runner.vcpus,
    seconds: Math.round(seconds * 10) / 10,
    // GitHub's build time over this runner's: 2.6 means the build finished 2.6 times as fast.
    speed: Math.round((baseline[platform] / seconds) * 100) / 100,
  };
}

const round = (s) => Math.round(s * 10) / 10;
const out = {
  measuredAt: data.generated_at,
  baseline: Object.fromEntries(Object.entries(baseline).map(([k, v]) => [k, round(v)])),
  runners,
};
await writeFile(
  new URL("../src/data/runnersbench.json", import.meta.url),
  `${JSON.stringify(out, null, 2)}\n`,
);
console.log(`Wrote ${Object.keys(runners).length} providers, measured ${data.generated_at}`);
