// Oracle for decideRoute, written from docs/specs/runner-pick.md R2-R8.
// Property tests compare the real walk with this, so a drift fails with a shrunk world.
import { relayInputs, type RunnerOrder } from "@relayrunner/runner-order";
import { testRoute } from "../../src/routing/testing-route.ts";
import type { RouteDecision } from "../../src/routing/routing.ts";

export const WALK_KEYS = ["machine", "github", "blacksmith", "boat"] as const;
export type WalkKey = (typeof WALK_KEYS)[number];
export type MachineAns = "route" | "full" | "none" | "unhealthy";
export type GithubAns = "ok" | "limit" | "busy";
export type HostedAns = "ok" | "limit" | "no_access" | "unhealthy" | "busy";

export interface WalkWorld {
  order: WalkKey[];
  configured: WalkKey[];
  private: boolean;
  machine: MachineAns;
  machineOpen: boolean;
  github: GithubAns;
  blacksmith: HostedAns;
  boat: HostedAns;
}

export interface WalkAnswer {
  step: WalkKey | null;
  via: "pick" | "wait" | "fallback" | "none";
}

const LABELS: Record<WalkKey, string[]> = {
  machine: ["self-hosted"],
  github: ["ubuntu-latest"],
  blacksmith: ["blacksmith-2vcpu-ubuntu-2404"],
  boat: ["boat"],
};

const SKIPS_PUBLIC = new Set<WalkKey>(["boat"]);

export function oracle(world: WalkWorld): WalkAnswer {
  const skipped: { key: WalkKey; reason: string }[] = [];
  for (const key of world.order) {
    const skip = firstPass(world, key);
    if (skip === null) return { step: key, via: "pick" };
    skipped.push({ key, reason: skip });
  }
  const busy = skipped.find((step) => step.reason === "busy");
  if (busy) return { step: busy.key, via: "wait" };

  const unhealthy = skipped.find(
    (step) => step.reason === "unhealthy" || step.reason === "machine_unhealthy",
  );
  if (unhealthy?.reason === "machine_unhealthy") {
    if (world.machineOpen) return { step: "machine", via: "fallback" };
    const hosted = skipped.find((step) => step.reason === "unhealthy");
    if (hosted) return { step: hosted.key, via: "fallback" };
  } else if (unhealthy) {
    return { step: unhealthy.key, via: "fallback" };
  }
  const access = skipped.find((step) => step.reason === "no_access");
  if (access) return { step: access.key, via: "fallback" };
  return { step: null, via: "none" };
}

function firstPass(world: WalkWorld, key: WalkKey): string | null {
  if (!world.configured.includes(key)) return "not_configured";
  if (key === "machine") {
    if (!world.private) return "public_repo";
    if (world.machine === "route") return null;
    if (world.machine === "full") return "machine_full";
    if (world.machine === "unhealthy") return "machine_unhealthy";
    return "no_machine";
  }
  if (key === "github") {
    if (world.github === "ok") return null;
    return world.github;
  }
  if (!world.private && SKIPS_PUBLIC.has(key)) return "public_repo";
  const ans = world[key];
  return ans === "ok" ? null : ans;
}

export function orderOf(world: WalkWorld): RunnerOrder {
  return {
    steps: world.order.map((key) =>
      (key === "github" || key === "blacksmith" || key === "boat") &&
      world[key === "github" ? "github" : key] === "limit"
        ? { key, spendLimit: { usd: 1 } }
        : { key },
    ),
  };
}

export async function runWalk(world: WalkWorld): Promise<RouteDecision> {
  const named = Object.fromEntries(world.configured.map((key) => [key, LABELS[key]])) as Partial<
    Record<WalkKey, string[]>
  >;
  return testRoute(
    orderOf(world),
    { ...relayInputs(named), private: world.private },
    {
      pickMachine: async (ignoreHealth) => {
        if (world.machine === "unhealthy" && !ignoreHealth)
          return {
            reason: "machine_unhealthy",
            unhealthyMachines: [{ machine: "ci", cause: "disk_full", failures: 1, retryAt: 1 }],
          };
        if (world.machine === "route" || (ignoreHealth && world.machineOpen))
          return "rr-0123456789ab";
        if (world.machine === "full")
          return {
            reason: "machine_full",
            machineIds: ["m1"],
            full: [{ machine: "ci", slots: 1, running: 1 }],
          };
        return null;
      },
      githubUsage: async () =>
        world.github === "limit"
          ? {
              installationId: 1,
              accountLogin: "acme",
              accountType: "Organization",
              status: "ok",
              reason: null,
              plan: "free",
              quotaMinutes: 2000,
              usedMinutes: 1000,
              grossAmount: 6,
              netAmount: 5,
              overageAmount: 0,
              burnRatePerHour: 30,
              budget: null,
              cycleStart: "2026-11-01T00:00:00.000Z",
              readAt: "2026-11-09T18:00:00.000Z",
              spendApp: true,
              enterprise: null,
            }
          : null,
      spend: async () => ({ account: "acme", spentUsd: 5 }),
      health: async (key) =>
        (key === "blacksmith" && world.blacksmith === "unhealthy") ||
        (key === "boat" && world.boat === "unhealthy")
          ? { misses: 3, retryAt: 1 }
          : null,
      access: async (key) =>
        (key === "blacksmith" && world.blacksmith === "no_access") ||
        (key === "boat" && world.boat === "no_access")
          ? { cause: "missed", retryAt: 1 }
          : null,
      room: async (key) => {
        const busy =
          (key === "github" && world.github === "busy") ||
          (key === "blacksmith" && world.blacksmith === "busy") ||
          (key === "boat" && world.boat === "busy");
        return busy
          ? { reason: "running_limit", running: { used: 1, needs: 1, limit: 1, unit: "jobs" } }
          : null;
      },
    },
  );
}

export function shrinkWorld(world: WalkWorld): WalkWorld[] {
  const out: WalkWorld[] = [];
  if (world.order.length > 1)
    for (let i = 0; i < world.order.length; i++)
      out.push({ ...world, order: world.order.filter((_, j) => j !== i) });
  if (world.configured.length > 0)
    for (const key of world.configured)
      out.push({ ...world, configured: world.configured.filter((each) => each !== key) });
  if (world.private) out.push({ ...world, private: false });
  if (world.machine !== "none") out.push({ ...world, machine: "none" });
  if (world.machineOpen) out.push({ ...world, machineOpen: false });
  if (world.github !== "ok") out.push({ ...world, github: "ok" });
  if (world.blacksmith !== "ok") out.push({ ...world, blacksmith: "ok" });
  if (world.boat !== "ok") out.push({ ...world, boat: "ok" });
  return out;
}
