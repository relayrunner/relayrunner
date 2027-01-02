// Which runner order a job walks. Every reader goes through resolveRunnerOrder, the router's pick
// (src/durable-objects/router.ts) and the order routes (src/routes/workspaces.ts) alike.
//
// Each workspace has an order, workspace.runner_order, and a repository can have its own
// (repo_runner_order, #709): a full copy its jobs walk instead. A workspace can also keep router
// configs by name (router_config), which a relay asks for with `router: <name>`; that job walks
// the config's order whatever its repository's. Caps don't depend on the order:
// GitHub minutes and provider spend are counted per GitHub account, and free minutes per
// workspace, so a repository with its own order shares them with the rest of the workspace.
import {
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
import { and, asc, count, eq, inArray, type SQL } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { isInternalWorkspace } from "../operator/internal-workspaces.ts";
import { sha256Hex } from "../sha256.ts";

/** Where an order came from: the workspace's, the repository's own, or a router config's. */
export type RunnerOrderScope = "workspace" | "repository" | "router";

export interface ResolvedRunnerOrder {
  order: RunnerOrder;
  scope: RunnerOrderScope;
  // The order as saved, or null when nobody saved one and the default applies.
  stored: string | null;
  // A router config's name.
  name?: string;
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
const alias = schema.routerAlias;

/**
 * The order a job walks: its relay's router config's (`router: <name>`), or else its
 * repository's own, or else the workspace's. `{ missing }` when it asked for a name the workspace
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
  return (valid && (await routerConfigOrder(db, workspaceId, valid))) || { missing: name };
}

/**
 * The order of the router config that has this name, or had it before a rename, or null when the
 * workspace has none. `name` in the answer is the one it has now.
 */
export async function routerConfigOrder(
  db: Db,
  workspaceId: string,
  name: string,
): Promise<ResolvedRunnerOrder | null> {
  const [row] = await db
    .select({ name: named.name, order: named.runnerOrder })
    .from(named)
    .where(and(eq(named.workspaceId, workspaceId), eq(named.name, name)))
    .limit(1);
  // Only a name no config has now costs a second read.
  const [found] = row
    ? [row]
    : await orNone(
        db
          .select({ name: named.name, order: named.runnerOrder })
          .from(alias)
          .innerJoin(
            named,
            and(eq(named.workspaceId, alias.workspaceId), eq(named.name, alias.router)),
          )
          .where(and(eq(alias.workspaceId, workspaceId), eq(alias.name, name)))
          .limit(1),
      );
  return found
    ? {
        order: readRunnerOrder(found.order),
        scope: "router",
        stored: found.order,
        name: found.name,
      }
    : null;
}

/**
 * The order a repository's jobs walk when their relay names none: its own if it has one, else the
 * workspace's. The workspace's when no repository is given.
 */
export async function resolveRunnerOrder(
  db: Db,
  workspaceId: string,
  repositoryId?: number,
): Promise<ResolvedRunnerOrder> {
  const [row] = await db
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
    .limit(1);
  if (row?.repository) {
    return { order: readRunnerOrder(row.repository), scope: "repository", stored: row.repository };
  }
  const stored = row?.workspace ?? null;
  return { order: readRunnerOrder(stored), scope: "workspace", stored };
}

/**
 * An order for the API: where it came from, whether it's the default, and its version, a short
 * hash that changes whenever the order does ("default" until someone saves one). A repository's
 * own order hashes differently from the same steps inherited, so giving a repository its own order
 * changes its version.
 */
export async function presentRunnerOrder({ order, scope, stored, name }: ResolvedRunnerOrder) {
  const hashed =
    scope === "repository"
      ? `repository:${stored}`
      : scope === "router"
        ? `router:${name}:${stored}`
        : stored;
  return {
    order,
    scope,
    ...(name && { name }),
    isDefault: !stored,
    version: hashed ? (await sha256Hex(hashed)).slice(0, 16) : "default",
  };
}

/** The repositories with their own order, by name. */
export function listRepoRunnerOrders(db: Db, workspaceId: string) {
  return db
    .select({ repositoryId: own.repositoryId, repository: own.repository })
    .from(own)
    .where(eq(own.workspaceId, workspaceId))
    .orderBy(asc(own.repository));
}

/** Gives a repository its own order, or replaces the one it has. */
export function saveRepoRunnerOrder(
  db: Db,
  workspaceId: string,
  repo: { id: number; fullName: string },
  stored: string,
  userId: string,
) {
  const values = {
    repository: repo.fullName,
    runnerOrder: stored,
    updatedBy: userId,
    updatedAt: new Date(),
  };
  return db
    .insert(own)
    .values({ workspaceId, repositoryId: repo.id, ...values })
    .onConflictDoUpdate({ target: [own.workspaceId, own.repositoryId], set: values });
}

/** Puts a repository back on the workspace's order. */
export function removeRepoRunnerOrder(db: Db, workspaceId: string, repositoryId: number) {
  return db
    .delete(own)
    .where(and(eq(own.workspaceId, workspaceId), eq(own.repositoryId, repositoryId)));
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

/** The names the workspace's router configs had before they were renamed. */
export function listRouterAliases(db: Db, workspaceId: string) {
  return orNone(
    db
      .select({ name: alias.name, router: alias.router })
      .from(alias)
      .where(eq(alias.workspaceId, workspaceId))
      .orderBy(asc(alias.name)),
  );
}

/**
 * Every name of a router config, given any of them, the one it has now first. What's saved about a
 * job has the name its router had when it was picked.
 */
export async function routerNames(db: Db, workspaceId: string, name: string): Promise<string[]> {
  const aliases = await listRouterAliases(db, workspaceId);
  const now = aliases.find((each) => each.name === name)?.router ?? name;
  return [now, ...aliases.filter((each) => each.router === now).map((each) => each.name)];
}

/** How many router configs the workspace keeps. */
export async function countRouterConfigs(db: Db, workspaceId: string) {
  const [row] = await db
    .select({ n: count() })
    .from(named)
    .where(eq(named.workspaceId, workspaceId));
  return row?.n ?? 0;
}

// Rows read before their table's migration has run: there are none yet.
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
 * one was renamed or removed since it was read: adding it back would take its old name from it.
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
 * Renames a router config. Relays that ask for its old name keep getting it. `to` has to be free: no
 * other config has the name, or had it.
 */
export function renameRouterConfig(
  db: Db,
  workspaceId: string,
  from: string,
  to: string,
  userId: string,
) {
  const mine = eq(alias.workspaceId, workspaceId);
  // One D1 batch, which runs as a transaction.
  return db.batch([
    db
      .update(named)
      .set({ name: to, updatedBy: userId, updatedAt: new Date() })
      .where(and(eq(named.workspaceId, workspaceId), eq(named.name, from))),
    // A config can go back to a name it had.
    db.delete(alias).where(and(mine, eq(alias.name, to))),
    db
      .update(alias)
      .set({ router: to })
      .where(and(mine, eq(alias.router, from))),
    db.insert(alias).values({ workspaceId, name: from, router: to }),
  ]);
}

/** Removes a router config. Relays that ask for it, by any name it had, fail from then on. */
export async function removeRouterConfig(db: Db, workspaceId: string, name: string) {
  const config = db
    .delete(named)
    .where(and(eq(named.workspaceId, workspaceId), eq(named.name, name)));
  try {
    await db.batch([
      db.delete(alias).where(and(eq(alias.workspaceId, workspaceId), eq(alias.router, name))),
      config,
    ]);
  } catch (error) {
    // No config had another name before router_alias's migration.
    if (!isMissingTable(error)) throw error;
    await config;
  }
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
    db
      .select({ id: workspace.id, order: own.runnerOrder })
      .from(workspace)
      .innerJoin(own, eq(own.workspaceId, workspace.id))
      .where(where),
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
