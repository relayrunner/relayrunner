// Sandbox providers: compute services where RelayRunner starts the runner itself, in the
// workspace's own account (bring your own key). Unlike a hosted runner service, which runs any job
// queued on its labels through its own GitHub App, a sandbox provider knows nothing about GitHub:
// RelayRunner mints a one-job runner for the job, asks the provider to start a sandbox with it, and
// watches and stops the sandbox. Each one is a step in the runner order, named by its id, and an
// adapter in the API (apps/api/src/sandboxes) that starts, checks and stops its sandboxes.

import { ADAPTER_IDS } from "@relayrunner/provider-catalog";
import type { ShapePlatform } from "./auto-sizes.ts";

// The ids live in sandbox-ids.ts, small enough for the dashboard's first load to carry.
import {
  isApiProvider,
  isSandboxProvider,
  SANDBOX_PROVIDER_IDS,
  type SandboxProviderId,
} from "./sandbox-ids.ts";
export {
  API_PROVIDER_IDS,
  type ApiProviderId,
  BALANCE_KEY,
  isApiProvider,
  isSandboxProvider,
  SANDBOX_PROVIDER_IDS,
  type SandboxProviderId,
} from "./sandbox-ids.ts";

/** What a provider's sandboxes can do, so the Router never sends a job one can't run. */
export interface SandboxCapabilities {
  // Whether a job can run Docker inside the sandbox.
  docker: boolean;
  platforms: readonly ShapePlatform[];
  maxCpu: number;
  maxMemoryMiB: number;
  // How it can keep cached directories between jobs, if it can.
  cache?: "volume";
}

export interface SandboxProvider {
  name: string;
  capabilities: SandboxCapabilities;
}

export const SANDBOX_PROVIDERS: Record<SandboxProviderId, SandboxProvider> = {
  // VM runtime limits (https://modal.com/docs/guide/sandboxes); the default gVisor runtime is
  // smaller and can't run Docker.
  modal: {
    name: "Modal",
    capabilities: {
      docker: true,
      platforms: ["linux"],
      maxCpu: 16,
      maxMemoryMiB: 32_768,
      cache: "volume",
    },
  },
  // RelayRunner's mock Provider API provider (relayrunner/mock-provider): a Cloudflare Container per
  // runner, on RelayRunner's own partner account rather than the workspace's.
  mock: {
    name: "Mock provider",
    capabilities: { docker: false, platforms: ["linux"], maxCpu: 4, maxMemoryMiB: 12_288 },
  },
  // A virtual machine per runner, on RelayRunner's own account.
  pcplace: {
    name: "PC Place",
    capabilities: { docker: true, platforms: ["linux"], maxCpu: 4, maxMemoryMiB: 16_384 },
  },
};

/**
 * A hosted runner cloud RelayRunner can also lease a machine from through its adapter
 * (providers/catalog/<id>/adapter.ts), on RelayRunner's account there and paid from the workspace's
 * balance: its Balance usage method. Its jobs still go to its labels when the workspace uses it by
 * subscription.
 */
export const leasesHosted = (key: string) => ADAPTER_IDS.includes(key) && !isSandboxProvider(key);

/**
 * A provider whose jobs the Router leases a machine for, held and settled by the label's
 * ProviderRunner: a Provider API provider, or a hosted runner cloud through its adapter.
 */
export const isLeaseProvider = (key: string) => isApiProvider(key) || leasesHosted(key);

/** The hosted runner clouds with an adapter (leasesHosted). */
export const LEASED_HOSTED_IDS: readonly string[] = ADAPTER_IDS.filter(
  (id) => !isSandboxProvider(id),
);

// The providers a per-job label can name: the sandbox providers and the hosted ones with an adapter.
const LABEL_PROVIDERS: readonly string[] = [...SANDBOX_PROVIDER_IDS, ...LEASED_HOSTED_IDS];

// The label a sandbox provider's job queues on. The Router answers a fresh one per job,
// `relayrunner-<provider>-<cpus>cpu-<id>`, so the one-job runner minted for it can only take that
// job, and the sandbox started for it gets the size the pick chose. Only the Router sends jobs to
// a sandbox provider: a workflow can't name one itself.
const LABEL_PREFIX = "relayrunner-";
const PICKED = /^(\d{1,3})cpu-[a-z0-9]{8,32}$/;

/** The label the Router answers for one job it sent to a sandbox provider. */
export const sandboxLabel = (provider: string, cpus: number, pickId: string) =>
  `${LABEL_PREFIX}${provider}-${cpus}cpu-${pickId}`;

/**
 * The provider and size of the per-job label the Router answered, if a job's labels hold one: a
 * sandbox provider, or a hosted one leased through its adapter (leasesHosted). Null otherwise.
 */
export function sandboxOfLabels(
  labels: readonly string[],
): { provider: string; label: string; cpus: number } | null {
  for (const label of labels) {
    const lower = label.toLowerCase();
    if (!lower.startsWith(LABEL_PREFIX)) continue;
    const rest = lower.slice(LABEL_PREFIX.length);
    for (const provider of LABEL_PROVIDERS) {
      const picked =
        rest.startsWith(`${provider}-`) && PICKED.exec(rest.slice(provider.length + 1));
      if (picked) return { provider, label, cpus: Number(picked[1]) };
    }
  }
  return null;
}

/**
 * The name of a runner on `label` that `provider` starts: the label itself, naming that provider in
 * place of the one the label was made for. A Balance job keeps its label when it moves to another
 * provider, so its runner's name is what says where it ran (ranOnLabels).
 */
export function leasedRunnerName(label: string, provider: string): string {
  const asked = sandboxOfLabels([label]);
  return asked && asked.provider !== provider
    ? sandboxLabel(provider, asked.cpus, label.slice(label.lastIndexOf("-") + 1))
    : label;
}

/**
 * A finished or running job's labels, for telling where it ran: when a Balance job moved to another
 * provider than its label names, that provider's label goes first. Any other job's labels as they are.
 */
export function ranOnLabels(labels: string[], runnerName: string | null | undefined): string[] {
  const asked = sandboxOfLabels(labels);
  if (!asked || !runnerName || !isLeaseProvider(asked.provider)) return labels;
  // A label's later runners end in a number of their own.
  const ran = sandboxOfLabels([runnerName]) ?? sandboxOfLabels([runnerName.replace(/-\d+$/, "")]);
  return ran && isLeaseProvider(ran.provider) && ran.provider !== asked.provider
    ? [ran.label, ...labels]
    : labels;
}

/**
 * The vCPUs a provider's leased machine has for a job asking for `vcpus`, or null when it has none
 * that big. A hosted provider's sizes are in its prices, which are checked when the lease is priced.
 */
export const leaseCpus = (provider: string, vcpus: number): number | null =>
  isSandboxProvider(provider) ? sandboxCpus(provider, vcpus) : Math.max(2, vcpus);

/**
 * The vCPUs a sandbox provider gives a job asking for `vcpus` on `platform`: the ask, at least 2,
 * or null when it has no sandbox that big or none on the platform.
 */
export function sandboxCpus(
  provider: SandboxProviderId,
  vcpus: number | undefined,
  platform: ShapePlatform = "linux",
): number | null {
  const { capabilities } = SANDBOX_PROVIDERS[provider];
  if (!capabilities.platforms.includes(platform)) return null;
  const cpus = Math.max(2, vcpus ?? 2);
  return cpus <= capabilities.maxCpu ? cpus : null;
}
