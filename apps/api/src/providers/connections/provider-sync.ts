// Reads real usage from the third-party providers workspaces connected (provider_connection). The
// hourly cron queues one sync per connection on the installation task queue
// (src/github/installation-tasks.ts), spread over the first 20 minutes of the hour. Each sync reads
// from where the last one ended, with an overlap for jobs that were still running, and replaces the
// rows it sees. A failure is recorded on the connection for the dashboard rather than thrown: the
// next hour tries again, or sooner when the provider said it was busy and for how long.
import { purgeBefore } from "../../ingest/purge.ts";
import {
  BILLING_PROVIDERS,
  isBillingProvider,
  type BillingProviderId,
} from "@relayrunner/providers";
import { and, eq, isNull, ne, or, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { createDb, type Db, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { enqueueInstallationTasks } from "../../github/installation-queue.ts";
import { workspaceLogin } from "../../github/installations.ts";
import { blacksmithSyncer } from "../../durable-objects/blacksmith-syncer.ts";
import {
  type AdapterContext,
  ADAPTERS,
  ProviderAuthError,
  ProviderBusyError,
  type Usage,
  type UsageWindow,
} from "./billing/index.ts";
import { connectionBearer } from "./boat-oauth.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";
import { setReportedDay } from "../prices/provider-spend.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// A first sync reads this far back.
const FIRST_SYNC_MS = 30 * DAY_MS;
// GitHub stops a job after 6 hours, so a job that started before the last sync ended has finished
// by the time this much more has passed.
const OVERLAP_MS = 7 * HOUR_MS;
// Every provider answers at least this far back (Depot's limit is 90 days).
const MAX_WINDOW_MS = 89 * DAY_MS;
export const USAGE_RETENTION_MS = 90 * DAY_MS;
// The hourly syncs are spread over this many seconds, as signals' are: all at once, their reads and
// writes held up D1 for webhooks and picks.
const SPREAD_SECONDS = 20 * 60;

// How often a sync asks a busy provider (429) again, and the longest it waits each time. Together
// they end before the next hourly sync.
const MAX_BUSY_RETRIES = 2;
const MAX_BUSY_WAIT_SECONDS = 20 * 60;

export type ProviderSyncTask = {
  kind: "provider-sync";
  workspaceId: string;
  provider: string;
  /** How many times this sync has already asked again because the provider was busy. */
  retries?: number;
};

export function syncTask(workspaceId: string, provider: string): ProviderSyncTask {
  return { kind: "provider-sync", workspaceId, provider };
}

/** One connection's rows in any of the provider tables. */
export function byConnection(
  table: { workspaceId: SQLiteColumn; provider: SQLiteColumn },
  workspaceId: string,
  provider: string,
): SQL {
  return and(eq(table.workspaceId, workspaceId), eq(table.provider, provider))!;
}

/**
 * The hourly cron: queue a sync of every connection. One whose token the provider refused waits
 * until someone replaces or tests it, rather than asking again every hour. An inactive workspace's
 * wait until the App is installed again.
 */
export async function syncProviderConnections(env: Env) {
  const { workspaceId, provider, failure } = schema.providerConnection;
  const connections = await createDb(env.DB)
    .select({ workspaceId, provider })
    .from(schema.providerConnection)
    .innerJoin(schema.workspace, eq(schema.workspace.id, workspaceId))
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(
      and(
        or(isNull(failure), ne(failure, "token_rejected")),
        isNull(schema.githubInstallation.uninstalledAt),
      ),
    );
  await enqueueInstallationTasks(
    env,
    connections.map((row) => syncTask(row.workspaceId, row.provider)),
    SPREAD_SECONDS,
  );
}

/** The hourly cron: drop synced usage past retention. */
export async function purgeOldProviderUsage(db: Db, now = new Date()) {
  const cutoff = new Date(now.getTime() - USAGE_RETENTION_MS);
  await purgeBefore(db, schema.providerJobUsage, schema.providerJobUsage.finishedAt, cutoff);
  await purgeBefore(db, schema.providerDailyUsage, schema.providerDailyUsage.day, cutoff);
}

/** Where the next sync starts and ends: after the last, less the overlap, within what providers keep. */
export function syncWindow(syncedThrough: Date | null, now: Date): UsageWindow {
  const start = syncedThrough
    ? syncedThrough.getTime() - OVERLAP_MS
    : now.getTime() - FIRST_SYNC_MS;
  return { start: new Date(Math.max(start, now.getTime() - MAX_WINDOW_MS)), end: now };
}

/** What an adapter runs with for a workspace, besides the token and options. */
export function adapterTools(
  env: Env,
  workspaceId: string,
  fetcher: typeof fetch = fetch,
): Pick<AdapterContext, "fetch" | "cli"> {
  return { fetch: fetcher, cli: blacksmithSyncer(env, workspaceId) };
}

/** Sync one connection. Never throws for a provider's answer; records it on the row instead. */
export async function syncConnection(
  env: Env,
  workspaceId: string,
  provider: string,
  now = new Date(),
  retries = 0,
): Promise<void> {
  const db = createDb(env.DB);
  const key = byConnection(schema.providerConnection, workspaceId, provider);
  const [connection] = await db.select().from(schema.providerConnection).where(key).limit(1);
  // Removed since the task was queued, or a provider this version doesn't know.
  if (!connection || !isBillingProvider(provider)) return;

  try {
    const token = await connectionBearer(env, db, workspaceId, provider, connection.token);
    const window = syncWindow(connection.syncedThrough, now);
    const usage = await ADAPTERS[provider].usage(
      {
        token,
        options: connection.options,
        // A bill that names each GitHub account (Ubicloud's) keeps the workspace's own share too.
        account: BILLING_PROVIDERS[provider].monthTotals
          ? ((await workspaceLogin(db, workspaceId)) ?? undefined)
          : undefined,
        ...adapterTools(env, workspaceId),
      },
      window,
    );
    // The cursor moves in the same batch as the last rows it covers, and not past rows still unread.
    await saveUsage(db, workspaceId, provider, usage, now, [
      db
        .update(schema.providerConnection)
        .set({
          lastSyncedAt: now,
          ...(!usage.incomplete && { syncedThrough: window.end, ...NO_FAILURE }),
        })
        .where(key),
    ]);
    if (usage.resetDay)
      await setReportedDay(db, workspaceId, provider, usage.resetDay, now.getTime());
    if (usage.incomplete) throw usage.incomplete;
    if (retries)
      log.info("provider.sync_retry_worked", "provider sync worked after waiting", {
        provider,
        workspaceId,
        retries,
      });
  } catch (error) {
    log.warn("provider.sync_failed", "provider sync failed", {
      provider,
      workspaceId,
      retries,
      error,
    });
    await db
      .update(schema.providerConnection)
      .set({
        failure: error instanceof ProviderAuthError ? "token_rejected" : "error",
        error: errorMessage(error).slice(0, 500),
        failedAt: now,
      })
      .where(key);
    if (!(error instanceof ProviderBusyError)) return;
    const { retryAfterSeconds } = error;
    const retrying = retries < MAX_BUSY_RETRIES && retryAfterSeconds <= MAX_BUSY_WAIT_SECONDS;
    log.info("provider.sync_busy", "provider asked the sync to wait", {
      provider,
      workspaceId,
      retries,
      retryAfterSeconds,
      retrying,
    });
    if (retrying)
      await env.INSTALLATION_TASKS.send(
        { ...syncTask(workspaceId, provider), retries: retries + 1 },
        { delaySeconds: retryAfterSeconds },
      );
  }
}

export const NO_FAILURE = { failure: null, error: null, failedAt: null };

// D1 runs a batch as one transaction; this keeps each one well inside its statement limits.
const BATCH = 50;

type Statement = Parameters<Db["batch"]>[0][number];

/** Upsert a sync's rows, with `after` in the final batch. */
export async function saveUsage(
  db: Db,
  workspaceId: string,
  provider: BillingProviderId,
  { jobs, days, shapes }: Usage,
  now: Date,
  after: Statement[] = [],
) {
  const shapeTable = schema.providerRunnerShape;
  // The provider listed every such label, so the ones it no longer has go.
  const shapeStatements: Statement[] = shapes
    ? [
        db.delete(shapeTable).where(byConnection(shapeTable, workspaceId, provider)),
        ...shapes.map((shape) =>
          db.insert(shapeTable).values({ workspaceId, provider, ...shape, syncedAt: now }),
        ),
      ]
    : [];
  const statements = [
    ...jobs.map((job) => {
      const { jobId, ...values } = job;
      return db
        .insert(schema.providerJobUsage)
        .values({ workspaceId, provider, jobId, ...values, syncedAt: now })
        .onConflictDoUpdate({
          target: [
            schema.providerJobUsage.workspaceId,
            schema.providerJobUsage.provider,
            schema.providerJobUsage.jobId,
          ],
          set: { ...values, syncedAt: now },
        });
    }),
    ...days.map((day) =>
      db
        .insert(schema.providerDailyUsage)
        .values({ workspaceId, provider, ...day, syncedAt: now })
        .onConflictDoUpdate({
          target: [
            schema.providerDailyUsage.workspaceId,
            schema.providerDailyUsage.provider,
            schema.providerDailyUsage.day,
            schema.providerDailyUsage.unit,
          ],
          set: { quantity: day.quantity, costUsd: day.costUsd, syncedAt: now },
        }),
    ),
    ...shapeStatements,
    ...after,
  ];
  for (let i = 0; i < statements.length; i += BATCH) {
    const [first, ...rest] = statements.slice(i, i + BATCH);
    if (first) await db.batch([first, ...rest]);
  }
}
