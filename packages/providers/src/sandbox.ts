// Sandbox providers: compute services where RelayRunner starts the runner itself, in the
// workspace's own account (bring your own key). Unlike a hosted runner service, which runs any job
// queued on its labels through its own GitHub App, a sandbox provider knows nothing about GitHub:
// RelayRunner mints a one-job runner for the job, asks the provider to start a sandbox with it, and
// watches and stops the sandbox. Each one is a step in the runner order, named by its id, and an
// adapter in the API (apps/api/src/sandboxes) that starts, checks and stops its sandboxes.

import type { ShapePlatform } from "./auto-sizes.ts";

/** The sandbox providers, in the order the dashboard offers them. */
export const SANDBOX_PROVIDER_IDS = ["modal"] as const;
export type SandboxProviderId = (typeof SANDBOX_PROVIDER_IDS)[number];

export const isSandboxProvider = (key: string): key is SandboxProviderId =>
  (SANDBOX_PROVIDER_IDS as readonly string[]).includes(key);

/** What a provider's sandboxes can do, so the Router never sends a job one can't run. */
export interface SandboxCapabilities {
  // Whether a job can run Docker inside the sandbox.
  docker: boolean;
  platforms: readonly ShapePlatform[];
  maxCpu: number;
  maxMemoryMiB: number;
  // How it can keep cached directories between jobs, if it can.
  cache?: "snapshot" | "volume";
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
      cache: "snapshot",
    },
  },
};

// The label a sandbox provider's job queues on. The Router answers a fresh one per job,
// `relayrunner-<provider>-<cpus>cpu-<id>`, so the one-job runner minted for it can only take that
// job, and the sandbox started for it gets the size the pick chose. The bare
// `relayrunner-<provider>` is for running a workflow on the provider directly, without the Router
// (prototype experiments).
const LABEL_PREFIX = "relayrunner-";
const PICKED = /^(\d{1,3})cpu-[a-z0-9]{8,32}$/;

/** The label the Router answers for one job it sent to a sandbox provider. */
export const sandboxLabel = (provider: SandboxProviderId, cpus: number, pickId: string) =>
  `${LABEL_PREFIX}${provider}-${cpus}cpu-${pickId}`;

/**
 * The sandbox provider a job's labels ask for, and whether the Router picked it (a per-job label)
 * or the workflow named the provider itself. Null when no label is a sandbox provider's.
 */
export function sandboxOfLabels(
  labels: readonly string[],
): { provider: SandboxProviderId; label: string; cpus?: number } | null {
  for (const label of labels) {
    const lower = label.toLowerCase();
    if (!lower.startsWith(LABEL_PREFIX)) continue;
    const rest = lower.slice(LABEL_PREFIX.length);
    for (const provider of SANDBOX_PROVIDER_IDS) {
      if (rest === provider) return { provider, label };
      const picked =
        rest.startsWith(`${provider}-`) && PICKED.exec(rest.slice(provider.length + 1));
      if (picked) return { provider, label, cpus: Number(picked[1]) };
    }
  }
  return null;
}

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
