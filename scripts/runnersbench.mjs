// The RunnersBench runners the site and the dashboard compare: one per provider and system. Used by
// apps/site/scripts/runnersbench.mjs and apps/web/scripts/benchmarks.mjs.
import providers from "../providers/catalog/order.json" with { type: "json" };

export const SOURCE = "https://runnersbench.com";

/** Which x64 runner stands for a provider that has several there. */
const PROFILES = {
  avrea: "avrea-ubuntu-24.04-4-vcpu",
  jog: "jog-max-4vcpu",
  warpbuild: "warp-ubuntu-2404-x64-4x",
};

export async function fetchBench(file) {
  const response = await fetch(`${SOURCE}/${file}`);
  if (!response.ok) throw new Error(`RunnersBench returned ${response.status} for ${file}`);
  return response.json();
}

/** The comparable rows of data.json under our provider ids, and who isn't in our catalog. */
export function comparableRunners(rows) {
  const supported = new Set([...providers, "github"]);
  const runners = [];
  const skipped = new Set();
  for (const row of rows) {
    const provider = row.provider === "runson" ? "runs-on" : row.provider;
    const { platform, label } = row;
    if (!supported.has(provider)) {
      skipped.add(row.provider_name);
      continue;
    }
    if (platform === "x64" && PROFILES[provider] && PROFILES[provider] !== label) continue;
    if (runners.some((r) => r.provider === provider && r.platform === platform))
      throw new Error(`Choose a profile for ${provider} on ${platform}`);
    runners.push({ ...row, provider });
  }
  for (const platform of ["x64", "arm64", "macos"])
    if (
      !runners.some((r) => r.provider === "github" && r.platform === platform && r.medians.ci_job)
    )
      throw new Error(`Missing GitHub baseline on ${platform}`);
  return { runners, skipped: [...skipped] };
}
