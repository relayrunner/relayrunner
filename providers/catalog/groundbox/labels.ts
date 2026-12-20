// A Groundbox label names its rate in prices.json, give or take an image: groundbox-4vcpu and
// groundbox-4vcpu-ubuntu-2404 are groundbox-4vcpu, groundbox-8vcpu-ubuntu-2404-arm is
// groundbox-8vcpu-arm. A size prices.json has no rate for isn't one Groundbox sells. The auto size
// (`groundbox`, `groundbox-auto-<name>`) picks a size per job, so its label doesn't say.
// https://groundbox.dev/pricing, https://groundbox.dev/docs/ci/arm64, https://groundbox.dev/windows-ci
import type { Labels, RunnerSize } from "../types.ts";
import { ratesOf } from "../prices.ts";
import type { PricesManifest } from "../schema/schema.ts";
import prices from "./prices.json" with { type: "json" };

const RATES = ratesOf(prices as PricesManifest);

// Labels with no size in them, and the rate each is.
const BARE: Record<string, string> = {
  "groundbox-macos": "macos",
  "groundbox-macos-6vcpu": "macos-6vcpu",
  "groundbox-flex": "groundbox-flex-4vcpu",
  "groundbox-windows": "groundbox-windows-4vcpu",
  "groundbox-arm": "groundbox-4vcpu-arm",
};

// The macOS sizes: a 12 vCPU M6 with 12 GB, and 6 vCPU with 7 GB. https://groundbox.dev/macos-ci
// Every other size has 4 GB a vCPU.
const MACOS: Record<string, RunnerSize> = {
  macos: { vcpus: 12, memoryGb: 12 },
  "macos-6vcpu": { vcpus: 6, memoryGb: 7 },
};

function rate(label: string) {
  if (!label.startsWith("groundbox-")) return null;
  const rate =
    BARE[label] ??
    (label.includes("windows") ? label : label.replace(/-ubuntu-2[46]04(?=-arm$|$)/, ""));
  if (!Object.hasOwn(RATES, rate)) return null;
  return { rate, vcpus: MACOS[rate]?.vcpus ?? Number(/(\d+)vcpu/.exec(rate)![1]) };
}

export default {
  rate,
  size(label) {
    const found = rate(label);
    if (!found) return null;
    return MACOS[found.rate] ?? { vcpus: found.vcpus, memoryGb: found.vcpus * 4 };
  },
} satisfies Labels;
