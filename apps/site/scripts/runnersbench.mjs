// pnpm --dir apps/site refresh:benchmarks
// Keep one comparable runner per integration and platform. Review the highlights after a refresh.
import { writeFile } from "node:fs/promises";
import providers from "../../../providers/catalog/order.json" with { type: "json" };

const source = "https://runnersbench.com";
const response = await fetch(`${source}/data.json`);
if (!response.ok) throw new Error(`RunnersBench returned ${response.status}`);
const data = await response.json();
const supported = new Set([...providers, "github"]);
const profiles = {
  avrea: "avrea-ubuntu-24.04-4-vcpu",
  jog: "jog-max-4vcpu",
  warpbuild: "warp-ubuntu-2404-x64-4x",
};
const runners = [];
const skipped = new Set();
for (const row of data.runners) {
  const provider = row.provider === "runson" ? "runs-on" : row.provider;
  if (!supported.has(provider)) {
    skipped.add(row.provider_name);
    continue;
  }
  const { label, platform, vcpus, medians } = row;
  if (platform === "x64" && profiles[provider] && profiles[provider] !== label) continue;
  if (runners.some((r) => r.provider === provider && r.platform === platform)) {
    throw new Error(`Choose a profile for ${provider} on ${platform}`);
  }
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
for (const platform of ["x64", "arm64", "macos"]) {
  if (
    !runners.some((r) => r.provider === "github" && r.platform === platform && r.medians.ci_job)
  ) {
    throw new Error(`Missing GitHub baseline on ${platform}`);
  }
}
const asOf = new Date(data.generated_at).toISOString().slice(0, 10);
await writeFile(
  new URL("../src/data/runnersbench.json", import.meta.url),
  JSON.stringify({ source, asOf, runners }, null, 2) + "\n",
);
console.log(
  `Saved ${runners.length} runners for ${asOf}. Outside the catalog: ${[...skipped].join(", ")}`,
);
