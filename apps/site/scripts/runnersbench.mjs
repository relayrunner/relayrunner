// pnpm --dir apps/site refresh:benchmarks
// Keep one comparable runner per integration and platform. Review the highlights after a refresh.
import { writeFile } from "node:fs/promises";
import { comparableRunners, fetchBench, SOURCE } from "../../../scripts/runnersbench.mjs";

const data = await fetchBench("data.json");
const comparable = comparableRunners(data.runners);
const runners = [];
for (const { provider, label, platform, vcpus, medians } of comparable.runners) {
  const keys = ["ci_job", "ci_cost"];
  if (platform !== "arm64") keys.push("redis_build");
  if (platform === "x64") {
    keys.push(
      "docker_build",
      "docker_cached",
      "apt_install",
      "cache_restore",
      "fsync",
      "seq_write",
    );
  }
  const values = {};
  for (const key of keys) {
    const value = medians[key];
    if (value !== null && !(Number.isFinite(value) && value > 0)) {
      throw new Error(`Invalid ${key} for ${label}`);
    }
    values[key] = value === null ? null : Number(value.toFixed(key === "ci_cost" ? 8 : 4));
  }
  runners.push({ provider, label, platform, vcpus, medians: values });
}
const asOf = new Date(data.generated_at).toISOString().slice(0, 10);
await writeFile(
  new URL("../src/data/runnersbench.json", import.meta.url),
  JSON.stringify({ source: SOURCE, asOf, runners }, null, 2) + "\n",
);
console.log(
  `Saved ${runners.length} runners for ${asOf}. Outside the catalog: ${comparable.skipped.join(", ")}`,
);
