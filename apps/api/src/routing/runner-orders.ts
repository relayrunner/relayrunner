// Which runner order a job walks. Every reader goes through resolveRunnerOrder, the router's pick
// (src/durable-objects/router.ts) and the order routes (src/routes/workspaces.ts) alike.
//
// Each workspace has a first router, whose order is workspace.runner_order, and can keep router configs
// by name (router_config). A relay asks for any of them with `router: <name>`. Jobs whose relay names
// none walk the default router: the first one, until someone picks another (workspace_router).
// Repositories used to have orders of their own (#709). Each became a router config its repository is linked to (repo_router), which the
// repository's jobs walk when their relay names none. One whose name was taken keeps its own
// (repo_runner_order). No repository gets a new link or order. Caps don't depend on the order: GitHub
// minutes and provider spend are counted per GitHub account, and free minutes per workspace, so
// every order shares them.
import {
  FIRST_ROUTER_NAME,
  maxRunningOf,
  minutesLimitOf,
  routerNameOf,
  readRunnerOrder,
  type RunnerOrder,
  type RunnerKey,
} from "@relayrunner/runner-order";
import { AppError } from "@relayrunner/errors";
import { BALANCE_KEY } from "@relayrunner/providers";
import { isLeaseProvider } from "@relayrunner/providers/sandbox";
import { and, asc, count, eq, inArray, sql, type SQL } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { isInternalWorkspace } from "../operator/internal-workspaces.ts";
import { sha256Hex } from "../sha256.ts";

/** Where an order came from: the workspace's default, the repository's own, or a router asked for by name. */
export type RunnerOrderScope = "workspace" | "repository" | "router";

export interface ResolvedRunnerOrder {
  order: RunnerOrder;
  scope: RunnerOrderScope;
  // The order as saved, or null when nobody saved one and the default applies.
  stored: string | null;
  // The router's name, the one a repository is linked to included. None for the workspace's first
  // router when nobody asked for it by name.
  name?: string;
  /** Set on the workspace's first router, whose order is workspace.runner_order. */
  first?: true;
}

/** A job's ask for a router config the workspace doesn't have. Its relay fails. */
export interface MissingRouterConfig {
  missing: string;
}

// `router: balance:<provider>`. A router config's name can't hold a colon, so it's never one of those.
const BALANCE_TEST = "balance:";

/**
 * The one Balance provider a relay's `router: balance:<provider>` sends its job to, or null for any
 * other name. Operators try a provider this way before its Balance switch is on. Only our own
 * workspaces may ask (jobRunnerOrder).
 */
export function balanceTestProvider(name: string | null | undefined): string | null {
  const asked = name?.trim().toLowerCase();
  if (!asked?.startsWith(BALANCE_TEST)) return null;
  const provider = asked.slice(BALANCE_TEST.length);
  return isLeaseProvider(provider) ? provider : null;
}

const own = schema.repoRunnerOrder;
const named = schema.routerConfig;
const link = schema.repoRouter;
const choice = schema.workspaceRouter;

/** A repository's own order that no router config has replaced. */
const notLinked = (linked: boolean) =>
  linked
    ? sql`not exists (select 1 from ${link} where ${link.workspaceId} = ${own.workspaceId} and ${link.repositoryId} = ${own.repositoryId})`
    : undefined;

// Runs a query that reads repo_router, and until the table's migration has run, the same without it.
async function withLinks<T>(read: (linked: boolean) => Promise<T>): Promise<T> {
  try {
    return await read(true);
  } catch (error) {
    if (isMissingTable(error)) return read(false);
    throw error;
  }
}

/**
 * The order a job walks: its relay's router config's (`router: <name>`), or else the one its
 * repository is linked to or has of its own, or else the workspace's. `{ missing }` when it asked for a name the workspace
 * doesn't have, since walking another order could put its jobs where they were kept from. In our own
 * workspaces, `balance:<provider>` walks only the Balance step (balanceTestProvider).
 */
export async function jobRunnerOrder(
  db: Db,
  workspaceId: string,
  repositoryId: number,
  name?: string | null,
): Promise<ResolvedRunnerOrder | MissingRouterConfig> {
  if (!name) return resolveRunnerOrder(db, workspaceId, repositoryId);
  const tested = balanceTestProvider(name);
  if (tested && (await isInternalWorkspace(db, workspaceId)))
    return {
      order: { steps: [{ key: BALANCE_KEY }] },
      scope: "router",
      stored: null,
      name: BALANCE_TEST + tested,
    };
  // A name no order can have is missing without a lookup.
  const valid = routerNameOf(name);
  return (valid && (await routerOrder(db, workspaceId, valid))) || { missing: name };
}

/** The order of the router by that name, the workspace's first one included, or null for none. */
export async function routerOrder(
  db: Db,
  workspaceId: string,
  name: string,
): Promise<ResolvedRunnerOrder | null> {
  const [row] = await db
    .select({ order: named.runnerOrder })
    .from(named)
    .where(and(eq(named.workspaceId, workspaceId), eq(named.name, name)))
    .limit(1);
  if (row) return { order: readRunnerOrder(row.order), scope: "router", stored: row.order, name };
  const [names, [workspace]] = await Promise.all([
    routerNames(db, workspaceId),
    db
      .select({ order: schema.workspace.runnerOrder })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, workspaceId))
      .limit(1),
  ]);
  if (names.first !== name || !workspace) return null;
  const stored = workspace.order;
  return { order: readRunnerOrder(stored), scope: "router", stored, name, first: true };
}

/** The names of a workspace's first router and of its default one: the same until someone picks another. */
export async function routerNames(db: Db, workspaceId: string) {
  // The join leaves out a default that's gone.
  const [row] = await orNone(
    db
      .select({ first: choice.firstName, picked: named.name })
      .from(choice)
      .leftJoin(
        named,
        and(eq(named.workspaceId, choice.workspaceId), eq(named.name, choice.defaultRouter)),
      )
      .where(eq(choice.workspaceId, workspaceId))
      .limit(1),
  );
  const first = row?.first ?? FIRST_ROUTER_NAME;
  return { first, default: row?.picked ?? first };
}

/** Makes a router the one jobs walk when their relay names none. */
export function setDefaultRouter(db: Db, workspaceId: string, name: string, first: boolean) {
  const values = { defaultRouter: first ? null : name };
  return db
    .insert(choice)
    .values({ workspaceId, ...values })
    .onConflictDoUpdate({ target: choice.workspaceId, set: values });
}

/**
 * The order a repository's jobs walk when their relay names none: that of the router config it's
 * linked to, or its own, else the workspace's default router's. That one's when no repository is given.
 */
export async function resolveRunnerOrder(
  db: Db,
  workspaceId: string,
  repositoryId?: number,
): Promise<ResolvedRunnerOrder> {
  if (repositoryId !== undefined) {
    const linked = await linkedRouter(db, workspaceId, repositoryId);
    if (linked) return linked;
  }
  const [[row], [picked]] = await Promise.all([
    db
      .select({ workspace: schema.workspace.runnerOrder, repository: own.runnerOrder })
      .from(schema.workspace)
      .leftJoin(
        own,
        and(
          eq(own.workspaceId, schema.workspace.id),
          // No repository matches no row: ids are GitHub's, never negative.
          eq(own.repositoryId, repositoryId ?? -1),
        ),
      )
      .where(eq(schema.workspace.id, workspaceId))
      .limit(1),
    orNone(
      db
        .select({ name: named.name, stored: named.runnerOrder })
        .from(choice)
        .innerJoin(
          named,
          and(eq(named.workspaceId, choice.workspaceId), eq(named.name, choice.defaultRouter)),
        )
        .where(eq(choice.workspaceId, workspaceId))
        .limit(1),
    ),
  ]);
  if (row?.repository) {
    return { order: readRunnerOrder(row.repository), scope: "repository", stored: row.repository };
  }
  if (picked) return { order: readRunnerOrder(picked.stored), scope: "workspace", ...picked };
  const stored = row?.workspace ?? null;
  return { order: readRunnerOrder(stored), scope: "workspace", stored, first: true };
}

/** The router config a repository is linked to, or null. */
async function linkedRouter(
  db: Db,
  workspaceId: string,
  repositoryId: number,
): Promise<ResolvedRunnerOrder | null> {
  const [row] = await orNone(
    db
      .select({ name: named.name, stored: named.runnerOrder })
      .from(link)
      .innerJoin(named, and(eq(named.workspaceId, link.workspaceId), eq(named.name, link.router)))
      .where(and(eq(link.workspaceId, workspaceId), eq(link.repositoryId, repositoryId)))
      .limit(1),
  );
  return row
    ? {
        order: readRunnerOrder(row.stored),
        scope: "repository",
        stored: row.stored,
        name: row.name,
      }
    : null;
}

/**
 * An order for the API: where it came from, whether it's the default, and its version, a short
 * hash that changes whenever the order does ("default" until someone saves one). It's the same
 * however the router was asked for.
 */
export async function presentRunnerOrder({
  order,
  scope,
  stored,
  name,
  first,
}: ResolvedRunnerOrder) {
  const hashed = first
    ? stored
    : name
      ? `router:${name}:${stored}`
      : scope === "repository"
        ? `repository:${stored}`
        : stored;
  return {
    order,
    scope,
    ...(name && (scope === "router" ? { name } : { router: name })),
    isDefault: !stored,
    version: hashed ? (await sha256Hex(hashed)).slice(0, 16) : "default",
  };
}

/**
 * The repositories whose jobs walk another order than the workspace's without asking: the ones linked
 * to a router config (`router`), and the ones with an order of their own.
 */
export async function listRepoRunnerOrders(
  db: Db,
  workspaceId: string,
): Promise<{ repositoryId: number; repository: string; router?: string }[]> {
  const [links, owns] = await Promise.all([
    orNone(
      db
        .select({
          repositoryId: link.repositoryId,
          repository: link.repository,
          router: link.router,
        })
        .from(link)
        .where(eq(link.workspaceId, workspaceId)),
    ),
    listOwnOrders(db, workspaceId),
  ]);
  return [
    ...links,
    ...owns.map(({ repositoryId, repository }) => ({ repositoryId, repository })),
  ].sort((a, b) => (a.repository < b.repository ? -1 : a.repository > b.repository ? 1 : 0));
}

/** The orders repositories have of their own, as saved, without those a router config replaced. */
export function listOwnOrders(db: Db, workspaceId: string) {
  return withLinks((linked) =>
    db
      .select({
        repositoryId: own.repositoryId,
        repository: own.repository,
        stored: own.runnerOrder,
      })
      .from(own)
      .where(and(eq(own.workspaceId, workspaceId), notLinked(linked)))
      .orderBy(asc(own.repository)),
  );
}

/** Changes the order a repository has of its own. */
export function updateOwnOrder(
  db: Db,
  workspaceId: string,
  repositoryId: number,
  stored: string,
  userId: string,
) {
  return db
    .update(own)
    .set({ runnerOrder: stored, updatedBy: userId, updatedAt: new Date() })
    .where(and(eq(own.workspaceId, workspaceId), eq(own.repositoryId, repositoryId)));
}

/** Puts a repository on the workspace's default router: takes away its link and the order it has of its own. */
export async function removeRepoRunnerOrder(db: Db, workspaceId: string, repositoryId: number) {
  // Its own order goes first, so it never goes back to that one.
  await db
    .delete(own)
    .where(and(eq(own.workspaceId, workspaceId), eq(own.repositoryId, repositoryId)));
  await orNone(
    db
      .delete(link)
      .where(and(eq(link.workspaceId, workspaceId), eq(link.repositoryId, repositoryId)))
      .returning({ router: link.router }),
  );
}

/** The workspace's router configs, by name, as saved. None until the table's migration has run. */
export function listRouterConfigs(db: Db, workspaceId: string) {
  return orNone(
    db
      .select({ name: named.name, stored: named.runnerOrder })
      .from(named)
      .where(eq(named.workspaceId, workspaceId))
      .orderBy(asc(named.name)),
  );
}

/**
 * Every router of a workspace, its first one first, with which one is the default (`order` is that
 * one's) and the repositories whose jobs walk another without asking.
 */
export async function workspaceRouters(db: Db, workspaceId: string) {
  const [order, ownOrders, configs, names] = await Promise.all([
    resolveRunnerOrder(db, workspaceId),
    listRepoRunnerOrders(db, workspaceId),
    listRouterConfigs(db, workspaceId),
    routerNames(db, workspaceId),
  ]);
  const first = order.first ? order : await routerOrder(db, workspaceId, names.first);
  const routerConfigs = configs.map(({ name, stored }) => ({
    name,
    order: readRunnerOrder(stored),
  }));
  return {
    order,
    /** Whether someone has saved the first router's order. */
    firstSaved: !!first?.stored,
    defaultRouter: order.name ?? names.first,
    firstRouter: names.first,
    routers: [...(first ? [{ name: names.first, order: first.order }] : []), ...routerConfigs],
    routerConfigs,
    ownOrders,
  };
}

/** How many router configs the workspace keeps. */
export async function countRouterConfigs(db: Db, workspaceId: string) {
  const [row] = await db
    .select({ n: count() })
    .from(named)
    .where(eq(named.workspaceId, workspaceId));
  return row?.n ?? 0;
}

// A table read before its migration has run: it has no rows yet.
async function orNone<T>(rows: Promise<T[]>): Promise<T[]> {
  try {
    return await rows;
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

/**
 * Adds a router config, or with `exists` replaces the order of the one by that name. Throws when that
 * one was renamed or removed since it was read: adding it would bring the old name back.
 */
export async function saveRouterConfig(
  db: Db,
  workspaceId: string,
  name: string,
  stored: string,
  userId: string,
  exists: boolean,
) {
  const values = { runnerOrder: stored, updatedBy: userId, updatedAt: new Date() };
  if (!exists) {
    await db
      .insert(named)
      .values({ workspaceId, name, ...values })
      .onConflictDoUpdate({ target: [named.workspaceId, named.name], set: values });
    return;
  }
  const saved = await db
    .update(named)
    .set(values)
    .where(and(eq(named.workspaceId, workspaceId), eq(named.name, name)))
    .returning({ name: named.name });
  if (!saved.length) throw new AppError("RUNNER_ORDER_CHANGED");
}

/**
 * Renames a router, which keeps the repositories linked to it and stays the default if it is. Relays
 * that ask for the old name fail from then on. `to` has to be free.
 */
export async function renameRouter(
  db: Db,
  workspaceId: string,
  from: string,
  to: string,
  userId: string,
) {
  const names = await routerNames(db, workspaceId);
  if (names.first === from) {
    await db
      .insert(choice)
      .values({ workspaceId, firstName: to })
      .onConflictDoUpdate({ target: choice.workspaceId, set: { firstName: to } });
    return;
  }
  const config = () =>
    db
      .update(named)
      .set({ name: to, updatedBy: userId, updatedAt: new Date() })
      .where(and(eq(named.workspaceId, workspaceId), eq(named.name, from)));
  // One D1 batch, which runs as a transaction.
  await withLinks<unknown>((linked) =>
    linked
      ? db.batch([
          config(),
          db
            .update(link)
            .set({ router: to })
            .where(and(eq(link.workspaceId, workspaceId), eq(link.router, from))),
          // Without a default of its own, the workspace may not have the table yet.
          ...(names.default === from
            ? [
                db
                  .update(choice)
                  .set({ defaultRouter: to })
                  .where(and(eq(choice.workspaceId, workspaceId), eq(choice.defaultRouter, from))),
              ]
            : []),
        ])
      : config(),
  );
}

/** Removes a router config. Relays that ask for it fail from then on. */
export function removeRouterConfig(db: Db, workspaceId: string, name: string) {
  return db.delete(named).where(and(eq(named.workspaceId, workspaceId), eq(named.name, name)));
}

/** Whether a stored order has a GitHub step that's on with a minutes limit. */
const limitsGitHubMinutes = (stored: string | null) =>
  readRunnerOrder(stored).steps.some(
    (step) => step.key === "github" && !step.skipped && !!minutesLimitOf(step),
  );

/** Every order of the workspaces `where` picks: their own, their repositories' and router configs'. */
async function storedOrders(db: Db, where: SQL | undefined) {
  const { workspace } = schema;
  const [workspaces, repos, names] = await Promise.all([
    db.select({ id: workspace.id, order: workspace.runnerOrder }).from(workspace).where(where),
    withLinks((linked) =>
      db
        .select({ id: workspace.id, order: own.runnerOrder })
        .from(workspace)
        .innerJoin(own, eq(own.workspaceId, workspace.id))
        .where(and(where, notLinked(linked))),
    ),
    orNone(
      db
        .select({ id: workspace.id, order: named.runnerOrder })
        .from(workspace)
        .innerJoin(named, eq(named.workspaceId, workspace.id))
        .where(where),
    ),
  ]);
  return [...workspaces, ...repos, ...names];
}

/**
 * The workspaces, of those given, whose order, any repository's own or any router config's limits the
 * GitHub step's minutes. Callers pass the few workspaces whose GitHub minutes can't be read.
 */
export async function workspacesLimitingGitHubMinutes(db: Db, workspaceIds: string[]) {
  if (!workspaceIds.length) return new Set<string>();
  const orders = await storedOrders(db, inArray(schema.workspace.id, workspaceIds));
  return new Set(orders.filter((row) => limitsGitHubMinutes(row.order)).map((row) => row.id));
}

/**
 * The providers some step limits with `maxRunning`, in any order of the installation's workspace:
 * its own, a repository's or a router config's.
 */
export async function runningLimitProviders(
  db: Db,
  installationId: number,
): Promise<Set<RunnerKey>> {
  const orders = await storedOrders(db, eq(schema.workspace.installationId, installationId));
  return new Set(
    orders.flatMap(({ order }) =>
      readRunnerOrder(order)
        .steps.filter((step) => !step.skipped && maxRunningOf(step))
        .map((step) => step.key),
    ),
  );
}
