// The Router page's sample workspace for the dev preview (lib/sample/answers.ts). `?sample=` on
// the page picks a variant: `enterprise` an org inside a GitHub enterprise, whose minutes can't be
// checked, `personal` a personal account whose owner hasn't signed in, `default` the order a new
// workspace starts with, `no-blacksmith` a workspace that hasn't connected Blacksmith, so its step
// can't stop at the free minutes yet, `no-groundbox` the same for Groundbox,
// `sponsored-groundbox` a Groundbox team on a plan without free minutes, `boat` (connected) or
// `no-boat` an uncapped Boat step, `boat-rejected` a Boat connection whose token Boat refused, `capped` an order where every step has a spend cap, so jobs have nowhere to go after the last one, and `site` the order the site's screenshots show.
import {
  DEFAULT_RUNNER_ORDER,
  type FreeMinutesProvider,
  type RunnerOrder,
} from "@relayrunner/runner-order";
import type { FreeMinutes } from "../free-minutes.ts";
import { sampleFreeMinutes } from "./free-minutes.ts";
import { sampleConnections } from "./provider-connections.ts";
import type { ProviderSpend } from "../provider-spend.ts";
import type { RouterConfigOrder, RepoRunnerOrder, RunnerOrderResponse } from "../runner-order.ts";
import { sampleParam } from "./param.ts";
import { sampleRouterSetup } from "./router-setup.ts";

// The orders saved so far, until the page reloads. acme/site starts with its own, and `lite` is the
// one router config. `null` is the workspace's before anyone saves it, which `?sample=` picks.
const saved: {
  workspace: RunnerOrder | null;
  repos: Map<string, RunnerOrder>;
  routers: Map<string, RunnerOrder>;
} = {
  workspace: null,
  repos: new Map([
    ["acme/site", { steps: [{ key: "machine", runners: "shared" }, { key: "github" }] }],
  ]),
  routers: new Map([
    ["lite", { steps: [{ key: "machine" }, { key: "github", limit: { percent: 100 } }] }],
  ]),
};

const repositoryId = (repo: string) =>
  sampleRouterSetup().repos.find(({ fullName }) => fullName === repo)?.id ?? 1;

/** The workspace's order, a repo's (its own, or the workspace's), or a router config's. */
export function sampleRunnerOrder(
  repo: string | null,
  name: string | null = null,
): RunnerOrderResponse | RepoRunnerOrder | RouterConfigOrder {
  if (name) {
    const order = saved.routers.get(name);
    if (!order) throw new Error(`No router config named ${name}`);
    return { order, isDefault: false, scope: "router", name, canEdit: true };
  }
  const workspace = saved.workspace
    ? { order: saved.workspace, isDefault: false }
    : sampleWorkspaceOrder();
  if (repo) {
    const own = saved.repos.get(repo);
    return {
      ...(own ? { order: own, isDefault: false } : workspace),
      scope: own ? "repository" : "workspace",
      repository: repo,
      repositoryId: repositoryId(repo),
      canEdit: true,
    };
  }
  return {
    ...workspace,
    ownOrders: [...saved.repos.keys()].map((repository) => ({
      repositoryId: repositoryId(repository),
      repository,
    })),
    routerConfigs: [...saved.routers.keys()].map((router) => ({ name: router })),
  };
}

/** Saves an order as the API would, or removes a repo's or router config's with `null`. */
export function saveSampleOrder(
  repo: string | null,
  name: string | null,
  order: RunnerOrder | null,
) {
  const [orders, key] = name ? [saved.routers, name] : [saved.repos, repo];
  if (!key) saved.workspace = order;
  else if (order) orders.set(key, order);
  else orders.delete(key);
  return order || !name ? sampleRunnerOrder(repo, name) : { router: name };
}

function sampleWorkspaceOrder(): RunnerOrderResponse {
  const sample = sampleParam();
  if (sample === "default" || sample === "new")
    return { order: DEFAULT_RUNNER_ORDER, isDefault: true };
  if (sample === "site")
    return {
      order: {
        steps: [
          { key: "machine" },
          { key: "github", limit: { percent: 100 } },
          { key: "blacksmith", limit: { percent: 100 } },
          { key: "groundbox", limit: { percent: 100 } },
          { key: "checklane", limit: { percent: 100 } },
          { key: "berrybox", spendLimit: { usd: 10 } },
        ],
      },
      isDefault: false,
    };
  if (sample === "boat" || sample === "no-boat" || sample === "boat-rejected")
    return {
      order: { steps: [{ key: "machine" }, { key: "boat" }, { key: "github" }] },
      isDefault: false,
    };
  // An Avrea step stopping at 90% of Avrea's free minutes (?sample=avrea, or ?sample=no-avrea
  // without a connection).
  if (sample === "avrea" || sample === "no-avrea")
    return {
      order: {
        steps: [{ key: "machine" }, { key: "avrea", limit: { percent: 90 } }, { key: "github" }],
      },
      isDefault: false,
    };
  // A workspace with no runner cloud's GitHub App, using them through the balance only
  // (?sample=balance-only).
  if (sample === "balance-only")
    return {
      order: {
        steps: [{ key: "groundbox" }, { key: "boat" }, { key: "machine" }, { key: "github" }],
      },
      isDefault: false,
    };
  if (sample === "capped")
    return {
      order: {
        steps: [
          { key: "machine" },
          { key: "github", spendLimit: { usd: 10 } },
          { key: "boat", spendLimit: { usd: 50 } },
        ],
      },
      isDefault: false,
    };
  // A sign-up credit used up, then a monthly cap (?sample=once).
  if (sample === "once")
    return {
      order: {
        steps: [
          { key: "machine" },
          { key: "luxor", spendLimit: { usd: 5, once: true } },
          { key: "depot", spendLimit: { usd: 50 } },
          { key: "github" },
        ],
      },
      isDefault: false,
    };
  // GitHub-hosted passes new jobs on while others wait too long there (?sample=max-wait).
  if (sample === "max-wait")
    return {
      order: {
        steps: [
          { key: "machine" },
          { key: "github", maxWait: { minutes: 10 } },
          { key: "blacksmith", limit: { percent: 80 }, maxWait: { minutes: 5 } },
          { key: "depot" },
        ],
      },
      isDefault: false,
    };
  // A partner provider step whose hold the balance doesn't cover (lib/sample/balance.ts).
  if (sample === "low-balance")
    return {
      order: { steps: [{ key: "machine" }, { key: "mock" }, { key: "github" }] },
      isDefault: false,
    };
  if (sample === "enterprise" || sample === "personal")
    return { order: { steps: [{ key: "machine" }, { key: "github" }] }, isDefault: false };
  return {
    order: {
      steps: [
        { key: "github", limit: { percent: 100 } },
        { key: "machine" },
        sample === "no-blacksmith"
          ? { key: "blacksmith" }
          : { key: "blacksmith", limit: { percent: 100 } },
        { key: "boat", spendLimit: { usd: 50 } },
        sample === "no-groundbox"
          ? { key: "groundbox" }
          : { key: "groundbox", limit: { percent: 100 } },
        { key: "depot" },
        { key: "github" },
      ],
    },
    isDefault: false,
  };
}

export function sampleRouterFreeMinutes(provider: FreeMinutesProvider): FreeMinutes {
  const sample = sampleParam();
  if (provider === "groundbox" && sample === "sponsored-groundbox")
    return {
      ...sampleFreeMinutes("groundbox", true),
      status: "not_available",
      reason: "no_free_minutes",
      plan: "sponsored",
      balanceUsd: 50,
    };
  return sampleFreeMinutes(provider, sample !== `no-${provider}` && sample !== "balance-only");
}

/**
 * Depot connected and synced, plus Boat with `?sample=boat`, or Boat with a refused token with
 * `?sample=boat-rejected`. Boat and Groundbox connect through their sign-ins.
 */
export function sampleRouterConnections() {
  const { connections } = sampleConnections();
  const signIn = ["boat" as const, "groundbox" as const];
  const sample = sampleParam();
  if (sample !== "boat" && sample !== "boat-rejected") return { connections, signIn };
  const rejected = sample === "boat-rejected";
  const day = 24 * 60 * 60_000;
  return {
    connections: connections.map((c) =>
      c.provider !== "boat"
        ? c
        : {
            ...c,
            connected: true,
            ...(rejected && {
              accountName: "acme",
              tokenHint: "Boat sign-in",
              lastSyncedAt: new Date(Date.now() - day).toISOString(),
              failure: "token_rejected" as const,
              error: "401 Unauthorized",
              failedAt: new Date(Date.now() - day / 2).toISOString(),
            }),
          },
    ),
    signIn,
  };
}

// The API's answer: this month's spend and each one-time limit's.
export function sampleProviderSpend(): {
  spend: ProviderSpend["month"];
  totals: ProviderSpend["totals"];
} {
  return {
    spend: {
      boat: 41.6,
      depot: 12.4,
      blacksmith: 0,
      namespace: 7.25,
      lizard: 3.1,
      warpbuild: 18.9,
      ubicloud: 4.4,
      starsling: 9.75,
      monkci: 22.3,
      runloft: 6.8,
      berrybox: sampleParam() === "site" ? 6.8 : 15.2,
      latchkey: 27.5,
      celesto: 2.05,
      instabox: 11.6,
      groundbox: 5.4,
    },
    totals: { luxor: 6.2 },
  };
}
