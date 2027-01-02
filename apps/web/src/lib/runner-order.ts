import type { RunnerOrder } from "@relayrunner/runner-order";
import { api } from "@/lib/api";

export type NamedRouter = { name: string; order?: RunnerOrder };

/**
 * GET/PUT /api/workspaces/:id/runner-order. `isDefault` until the workspace saves one. `version`
 * changes whenever the order does. The workspace's is the default router's, and lists the repos whose
 * jobs walk another order without naming it and the routers relays ask for with `router: <name>`.
 */
export type RunnerOrderResponse = {
  order: RunnerOrder;
  isDefault: boolean;
  version?: string;
  /** `router` is the router config the repo is linked to, and absent when it has an order of its own. */
  ownOrders?: { repositoryId: number; repository: string; router?: string }[];
  /** Without the first one, from an API that doesn't answer `routers` yet. */
  routerConfigs?: NamedRouter[];
  /** Every router, the workspace's first one first. */
  routers?: NamedRouter[];
  /** The router jobs that name none use. */
  defaultRouter?: string;
  /** The router every workspace starts with, which can't be deleted. */
  firstRouter?: string;
};

/** The order a repo's jobs walk: its own, or the workspace's (`scope`). */
export type RepoRunnerOrder = RunnerOrderResponse & {
  scope: "workspace" | "repository";
  repository: string;
  repositoryId: number;
  /** Whether the signed-in user can change it: owners, admins, and people who can push to it. */
  canEdit: boolean;
};

/** One of the workspace's router configs' order. Owners and admins can change it (`canEdit`). */
export type RouterConfigOrder = RunnerOrderResponse & {
  scope: "router";
  name: string;
  canEdit: boolean;
};

/** Which order a request is for: a repo's (`repo`), a router config's (`router`), or the workspace's. */
export type OrderTarget = { repo?: string; router?: string };

const path = (workspaceId: string, { repo, router }: OrderTarget = {}) => {
  const query: Record<string, string> | null = repo ? { repo } : router ? { router } : null;
  return `/workspaces/${encodeURIComponent(workspaceId)}/runner-order${query ? `?${new URLSearchParams(query)}` : ""}`;
};

export function getRunnerOrder(workspaceId: string) {
  return api<RunnerOrderResponse>(path(workspaceId));
}

export function getRepoRunnerOrder(workspaceId: string, repo: string) {
  return api<RepoRunnerOrder>(path(workspaceId, { repo }));
}

export function getRouterConfigOrder(workspaceId: string, name: string) {
  return api<RouterConfigOrder>(path(workspaceId, { router: name }));
}

/**
 * Saves the workspace's order, gives a repo its own, or saves a router config's. A refused order fails
 * with RUNNER_ORDER_INVALID, its message the first problem found. `version: "new"` only adds a
 * router config, failing with RUNNER_ORDER_CHANGED when the name is taken.
 */
export function saveRunnerOrder(
  workspaceId: string,
  order: RunnerOrder & { version?: string },
  target?: OrderTarget,
) {
  return api<RunnerOrderResponse>(path(workspaceId, target), {
    method: "PUT",
    body: JSON.stringify(order),
  });
}

/** Puts `repo` back on the workspace's order: removes its own, or its link to a router config. */
export function removeRepoOrder(workspaceId: string, repo: string) {
  return api<RunnerOrderResponse>(path(workspaceId, { repo }), { method: "DELETE" });
}

/** Makes a router the one jobs that name none use. */
export function makeDefaultRouter(workspaceId: string, name: string) {
  return api<{ router: string }>(path(workspaceId, { router: name }), {
    method: "PATCH",
    body: JSON.stringify({ makeDefault: true }),
  });
}

/** Renames a router. Relays that ask for its old name fail from then on. */
export function renameRouterConfig(workspaceId: string, name: string, to: string) {
  return api<{ router: string }>(path(workspaceId, { router: name }), {
    method: "PATCH",
    body: JSON.stringify({ name: to }),
  });
}

/** Removes a router config. Relays that ask for it fail from then on. */
export function removeRouterConfig(workspaceId: string, name: string) {
  return api<{ router: string }>(path(workspaceId, { router: name }), { method: "DELETE" });
}
