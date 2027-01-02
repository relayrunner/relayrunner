// The routers New router offers to start from.
import { HOSTED_PROVIDER_IDS, type HostedProviderId } from "@relayrunner/providers";
import type { RunnerOrder } from "@relayrunner/runner-order";
import { providerInfo } from "@/lib/provider-catalog";

export type RouterPreset = { name: string; line: string; order: RunnerOrder };

export const ROUTER_PRESETS: RouterPreset[] = [
  {
    name: "macos",
    line: "iOS and Mac builds",
    order: {
      steps: [
        { key: "machine" },
        { key: "groundbox", spendLimit: { usd: 50 } },
        { key: "instabox" },
      ],
    },
  },
  {
    name: "release",
    line: "Deploys that can't wait",
    order: {
      steps: [
        { key: "github", limit: { percent: 100 } },
        { key: "blacksmith", spendLimit: { usd: 50 } },
      ],
    },
  },
  {
    name: "agents",
    line: "Agents, up to $20",
    order: {
      steps: [
        { key: "machine" },
        { key: "github", limit: { percent: 100 } },
        { key: "ubicloud", spendLimit: { usd: 20 } },
      ],
    },
  },
  {
    name: "lite",
    line: "Checks that stay free",
    order: { steps: [{ key: "machine" }, { key: "github", limit: { percent: 100 } }] },
  },
  {
    name: "heavy",
    line: "Big builds and e2e",
    order: {
      steps: [
        { key: "blacksmith", spendLimit: { usd: 250 } },
        { key: "depot", spendLimit: { usd: 100 } },
      ],
    },
  },
];

// Whether everyone can add the preset's runners: each provider is Live (Admin › Providers).
export const isOffered = ({ order }: { order: RunnerOrder }) =>
  order.steps.every(
    ({ key }) =>
      !HOSTED_PROVIDER_IDS.some((id) => id === key) ||
      providerInfo(key as HostedProviderId).status === "live",
  );
