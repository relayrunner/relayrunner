import type { RunnerOrder } from "@relayrunner/runner-order";
import { decideRoute, type RouteRequest, type RouteChecks } from "./routing.ts";

// An uncapped workspace with no machine, no sandbox and healthy providers.
export function testRoute(
  order: RunnerOrder,
  job: RouteRequest,
  overrides: Partial<RouteChecks> = {},
) {
  return decideRoute(order, job, {
    catalog: [],
    over: null,
    githubBudget: null,
    githubRefused: null,
    spendLimits: new Map(),
    pickMachine: async () => null,
    githubUsage: async () => null,
    providerMinutes: async () => null,
    spend: async () => ({ account: "", spentUsd: 0 }),
    held: async () => null,
    publicRepos: async () => false,
    sandbox: async () => null,
    backlog: async () => null,
    room: async () => null,
    releaseRunning: () => {},
    health: async () => null,
    access: async () => null,
    claimTrial: async () => null,
    stuck: async () => false,
    ...overrides,
  });
}
