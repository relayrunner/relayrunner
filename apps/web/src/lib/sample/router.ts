// The Router page's sample workspace for the dev preview (lib/sample/answers.ts). `?sample=` on
// the page picks a variant: `enterprise` an org inside a GitHub enterprise, whose minutes can't be
// checked, `personal` a personal account whose owner hasn't signed in, `default` the order a new
// workspace starts with, `no-blacksmith` a workspace that hasn't connected Blacksmith, so its step
// can't stop at the free minutes yet, `no-groundbox` the same for Groundbox,
// `sponsored-groundbox` a Groundbox team on a plan without free minutes, `boat` (connected) or
// `no-boat` an uncapped Boat step, `boat-rejected` a Boat connection whose token Boat refused, `capped` an order where every step has a spend cap, `caps` steps capped in minutes and in dollars, so jobs have nowhere to go after the last one, and `site` the order the site's screenshots show.
import {
  DEFAULT_RUNNER_ORDER,
  FIRST_ROUTER_NAME,
  type FreeMinutesProvider,
  nextReset,
  type RunnerOrder,
} from "@relayrunner/runner-order";
import type { HostedProviderId } from "@relayrunner/providers";
import type { FreeMinutes } from "../free-minutes.ts";
import { sampleFreeMinutes } from "./free-minutes.ts";
import type { ProviderConnection } from "../provider-connections.ts";
import { sampleConnections } from "./provider-connections.ts";
import type { ProviderSpend } from "../provider-spend.ts";
import { linuxPrice } from "./shared.ts";
import type { RouterConfigOrder, RepoRunnerOrder, RunnerOrderResponse } from "../runner-order.ts";
import {
  daysThisMonth,
  groupLanes,
  includedUsed,
  REPOSITORIES,
  sampleLanes,
  sum,
  tally,
} from "./ledger.ts";
import { sampleParam } from "./param.ts";

/**
 * The workspace's order: machines, then what's included with GitHub, then runner clouds up to a cap,
 * as the sample's jobs went (ledger.ts).
 */
export const SAMPLE_ORDER: RunnerOrder = {
  steps: [
    { key: "machine" },
    { key: "github", limit: { percent: 100 } },
    { key: "blacksmith", spendLimit: { usd: 250 } },
    { key: "depot", spendLimit: { usd: 100 } },
    { key: "ubicloud", spendLimit: { usd: 20 } },
    { key: "github" },
  ],
};

// The orders saved so far, until the page reloads. acme/site is linked to the `previews` router, which
// was its own order, and its jobs don't name one.
const saved: {
  /** The router config each linked repo uses. */
  links: Map<string, string>;
  routers: Map<string, RunnerOrder>;
  /** The router jobs that name none use, and the workspace's first one. */
  default: string;
  first: string;
} = {
  first: FIRST_ROUTER_NAME,
  default: FIRST_ROUTER_NAME,
  links: new Map([["acme/site", "previews"]]),
  routers: new Map([
    ["lite", { steps: [{ key: "machine" }, { key: "github", limit: { percent: 100 } }] }],
    ["previews", { steps: [{ key: "machine", runners: "shared" }, { key: "github" }] }],
  ]),
};

const repositoryId = (repo: string) => REPOSITORIES[repo as keyof typeof REPOSITORIES] ?? 1;

/** The workspace's order, a repo's (its router config's, or the workspace's), or a router config's. */
export function sampleRunnerOrder(
  repo: string | null,
  name: string | null = null,
): RunnerOrderResponse | RepoRunnerOrder | RouterConfigOrder {
  nameFirst();
  if (name) {
    const order = saved.routers.get(name);
    if (!order) throw new Error(`No router config named ${name}`);
    return { order, isDefault: false, scope: "router", name, canEdit: true };
  }
  const order = saved.routers.get(saved.default)!;
  const workspace = { order, isDefault: order === DEFAULT_RUNNER_ORDER };
  if (repo) {
    const router = saved.links.get(repo);
    const own = router && saved.routers.get(router);
    return {
      ...(own ? { order: own, isDefault: false, router } : workspace),
      scope: own ? "repository" : "workspace",
      repository: repo,
      repositoryId: repositoryId(repo),
      canEdit: true,
    };
  }
  return {
    ...workspace,
    defaultRouter: saved.default,
    ownOrders: [...saved.links].map(([repository, router]) => ({
      repositoryId: repositoryId(repository),
      repository,
      router,
    })),
    firstRouter: saved.first,
    routers: [...saved.routers].map(([router, order]) => ({
      name: router,
      order,
    })),
  };
}

/** The router config each linked repo uses, by owner/name. */
export const sampleLinks = (): ReadonlyMap<string, string> => saved.links;

/** Saves an order as the API would, or with `null` removes a router config or a repo's link. */
export function saveSampleOrder(
  repo: string | null,
  name: string | null,
  order: RunnerOrder | null,
) {
  nameFirst();
  const router = name ?? (repo ? saved.links.get(repo) : null) ?? saved.default;
  if (repo && !order) saved.links.delete(repo);
  else if (order) saved.routers.set(router, order);
  else saved.routers.delete(router);
  return order || !name ? sampleRunnerOrder(repo, name) : { router: name };
}

/** Every workspace starts with one router, whose order `?sample=` picks. */
function nameFirst() {
  if (started) return;
  started = true;
  saved.routers = new Map([[saved.first, sampleWorkspaceOrder().order], ...saved.routers]);
}
let started = false;

/** The router config jobs that name none use. */
export const sampleDefault = () => saved.default;

export function makeSampleDefault(name: string) {
  saved.default = name;
  return { router: name };
}

/** Renames a router config as the API would. */
export function renameSampleRouter(from: string, to: string) {
  const { routers, links } = saved;
  const entries = [...routers].map(([name, order]) => [name === from ? to : name, order] as const);
  routers.clear();
  for (const [name, order] of entries) routers.set(name, order);
  for (const [repo, router] of links) if (router === from) links.set(repo, to);
  if (saved.default === from) saved.default = to;
  if (saved.first === from) saved.first = to;
  return { router: to, previous: from };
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
          { key: "berrybox", spendLimit: { usd: 10 } },
          { key: "depot" },
        ],
      },
      isDefault: false,
    };
  if (sample === "boat" || sample === "no-boat" || sample === "boat-rejected")
    return {
      order: { steps: [{ key: "machine" }, { key: "boat" }, { key: "github" }] },
      isDefault: false,
    };
  if (sample === "quietrobot" || sample === "quietrobot-ended")
    return {
      order: { steps: [{ key: "machine" }, { key: "quietrobot" }, { key: "github" }] },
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
  // The Balance step between the free minutes and GitHub's paid ones (?sample=balance).
  if (sample === "balance")
    return {
      order: {
        steps: [
          { key: "machine" },
          { key: "blacksmith", limit: { percent: 100 } },
          { key: "github", limit: { percent: 100 } },
          { key: "balance" },
          { key: "github" },
        ],
      },
      isDefault: false,
    };
  if (sample === "caps")
    return {
      order: {
        steps: [
          { key: "github", limit: { percent: 100, minutes: 1500 } },
          { key: "blacksmith", spendLimit: { usd: 200, pastFree: true } },
          { key: "checklane", limit: { percent: 100, minutes: 1000 } },
          { key: "groundbox", spendLimit: { usd: 10 } },
          { key: "machine" },
        ],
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
  // Hosted steps that pass new jobs on once they're full (?sample=max-running).
  if (sample === "max-running")
    return {
      order: {
        steps: [
          { key: "machine" },
          { key: "namespace", maxRunning: { vcpus: 32 }, spendLimit: { usd: 50 } },
          { key: "depot", maxRunning: { jobs: 20 }, maxWait: { minutes: 5 } },
          { key: "github" },
        ],
      },
      isDefault: false,
    };
  // Strict minutes limits, with GitHub's last read failed (?sample=strict, ?sample=strict-stale).
  if (sample === "strict" || sample === "strict-stale")
    return {
      order: {
        steps: [
          { key: "github", limit: { percent: 90, strict: true } },
          { key: "blacksmith", limit: { percent: 80, strict: true } },
          { key: "machine" },
        ],
      },
      isDefault: false,
    };
  // A Balance step whose hold the balance doesn't cover (lib/sample/balance.ts).
  if (sample === "low-balance")
    return {
      order: { steps: [{ key: "machine" }, { key: "balance" }, { key: "github" }] },
      isDefault: false,
    };
  if (sample === "enterprise" || sample === "personal")
    return { order: { steps: [{ key: "machine" }, { key: "github" }] }, isDefault: false };
  // Steps that stop at a runner cloud's free minutes (?sample=no-blacksmith, no-groundbox or
  // sponsored-groundbox).
  if (sample === "no-blacksmith" || sample?.endsWith("-groundbox"))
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
  return { order: SAMPLE_ORDER, isDefault: false };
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
  const free = sampleFreeMinutes(
    provider,
    sample !== `no-${provider}`,
    reportedDays[provider] ?? resetDays[provider],
  );
  // The site's screenshot shows a month partway through, whatever day it's taken.
  if (provider !== "blacksmith" || free.status !== "ok" || sample === "site") return free;
  // What the sample's jobs have used this month (ledger.ts).
  const direct = groupLanes(
    sampleLanes(daysThisMonth()).filter(
      ({ route, runner }) => route === "direct" && runner.provider === provider,
    ),
    (lane) => lane.job,
  ).map(([job, lanes]) => {
    const { repository, workflow } = lanes[0]!;
    return { repository, workflow, job, minutes: tally(lanes).minutes };
  });
  const usedMinutes = includedUsed(provider).minutes;
  return {
    ...free,
    usedMinutes,
    burnRatePerHour: Math.round(usedMinutes / daysThisMonth() / 24),
    direct: { minutes: sum(direct, (each) => each.minutes), jobs: direct },
  };
}

/**
 * Depot connected and synced, plus Boat with `?sample=boat`, or Boat with a refused token with
 * `?sample=boat-rejected`, or Quiet Robot on its Free plan with `?sample=quietrobot`, and with its
 * key ended with `?sample=quietrobot-ended`. Boat and Groundbox connect through their sign-ins.
 */
export function sampleRouterConnections() {
  const { connections } = sampleConnections();
  const signIn = ["boat" as const, "groundbox" as const];
  const sample = sampleParam();
  if (sample === "quietrobot" || sample === "quietrobot-ended")
    return { connections: connections.map((c) => sampleQuietRobot(c, sample)), signIn };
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

function sampleQuietRobot(connection: ProviderConnection, sample: string): ProviderConnection {
  if (connection.provider !== "quietrobot") return connection;
  const at = (days: number) => new Date(Date.now() + days * 24 * 60 * 60_000).toISOString();
  const connected = { ...connection, connected: true, accountName: "acme", tokenHint: "k9Zd" };
  return sample === "quietrobot"
    ? { ...connected, lastSyncedAt: at(0), keyEndsAt: at(5) }
    : {
        ...connected,
        lastSyncedAt: at(-1),
        keyEndsAt: at(-1),
        failure: "token_rejected",
        error: "401 Unauthorized",
        failedAt: at(-1),
      };
}

// The days Groundbox, Avrea and Depot report, which count until another is picked on the Router page.
const reportedDays: NonNullable<ProviderSpend["reportedDays"]> = {
  groundbox: 12,
  avrea: 1,
  depot: 1,
};
const resetDays: NonNullable<ProviderSpend["resetDays"]> = { ...reportedDays };
export function setSampleResetDay(provider: HostedProviderId, day: number) {
  const previous = resetDays[provider] ?? 1;
  resetDays[provider] = day;
  return { provider, day, previous, resetsAt: nextReset(Date.now(), day).toISOString() };
}

// The API's answer: this month's spend (free minutes included, with what one is worth), each one-time limit's, and the days months reset on.
export function sampleProviderSpend(): {
  spend: ProviderSpend["month"];
  totals: ProviderSpend["totals"];
  freeMinuteUsd: ProviderSpend["freeMinuteUsd"];
  resetDays: ProviderSpend["resetDays"];
  reportedDays: ProviderSpend["reportedDays"];
} {
  const lanes = sampleLanes(daysThisMonth());
  const spent = (provider: string) =>
    Math.round(tally(lanes.filter((lane) => lane.runner.provider === provider)).cost * 100) / 100;
  return {
    spend: {
      boat: 41.6,
      depot: spent("depot"),
      blacksmith: spent("blacksmith"),
      namespace: 7.25,
      lizard: 3.1,
      warpbuild: 18.9,
      ubicloud: spent("ubicloud"),
      starsling: 9.75,
      monkci: 22.3,
      runloft: 6.8,
      berrybox: sampleParam() === "site" ? 6.8 : 15.2,
      latchkey: 27.5,
      celesto: 2.05,
      instabox: 11.6,
      groundbox: 14.4,
    },
    totals: { luxor: 6.2 },
    freeMinuteUsd: {
      blacksmith: linuxPrice("blacksmith", 2) ?? 0,
      groundbox: linuxPrice("groundbox", 2) ?? 0,
      checklane: linuxPrice("checklane", 2) ?? 0,
      jog: linuxPrice("jog", 2) ?? 0,
      avrea: linuxPrice("avrea", 2) ?? 0,
    },
    resetDays,
    reportedDays,
  };
}
