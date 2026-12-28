// Where a report reads single jobs and runs from: D1, or their copy in Postgres
// (docs/history-database.md). Both have the same tables and columns, so a report writes its SQL once,
// in what both databases understand (job-sql.ts), and asks its source to run it.
//
// Only job_timing, workflow_run and route_decision are read through a source. Saved days, workspaces, machines and
// prices are only in D1.
import { type GetColumnData, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Context } from "hono";
import type { AppEnv } from "../app.ts";
import { rootCause } from "../db/errors.ts";
import { type Db, schema } from "../db/index.ts";
import { isFlagOn } from "../flags.ts";
import type { HistoryDb } from "../history/index.ts";
import { log } from "../log.ts";
import { finishedIn, type JobOwner } from "./job-sql.ts";
import { updatedIn } from "./run-filters.ts";

const timing = schema.jobTiming;
const workflowRun = schema.workflowRun;
const decision = schema.routeDecision;

export interface JobSource {
  /** Whose jobs and runs: what a query passes to inWorkspace. */
  owner: JobOwner;
  all: <T>(query: SQL) => Promise<T[]>;
}

export const d1Source = (db: Db, owner: JobOwner): JobSource => ({
  owner,
  all: (query) => db.all(query),
});

/**
 * The rows of `select <columns> <from>`, each as Drizzle's own `select(columns)` would answer it.
 * `from` is the rest of the statement.
 */
export async function selectRows<C extends Record<string, SQLiteColumn>>(
  source: JobSource,
  columns: C,
  from: SQL,
) {
  const list = sql.join(Object.values(columns), sql`, `);
  const rows = await source.all<Record<string, unknown>>(sql`select ${list} ${from}`);
  const entries = Object.entries(columns);
  // A workflow report can decode thousands of rows. Avoid an entry array per field.
  return rows.map((row) => {
    const decoded: Record<string, unknown> = {};
    for (const [key, column] of entries) {
      const value = row[column.name];
      decoded[key] = value === null ? null : column.mapFromDriverValue(value);
    }
    return decoded as { [K in keyof C]: GetColumnData<C[K]> };
  });
}

// How long after a report starts it stops asking Postgres. A person is waiting, and D1 has the
// answer too.
const TIME_LIMIT_MS = 10_000;
// A job that finished, a run that changed, or a pick made, longer ago than this should have been copied.
const COPIED_WITHIN_MS = 2 * 60_000;

/**
 * Runs a report on Postgres when the `postgres-reports` flag is on for whoever asks, and on D1
 * otherwise. The report still answers when Postgres can't be reached, fails a query, takes too long
 * or is missing the newest jobs or runs: whatever is left is read from D1. A report that reads route_decision
 * passes `picks`, so its newest picks have to be there too.
 */
export async function withJobSource<T>(
  c: Context<AppEnv>,
  work: (source: JobSource) => Promise<T>,
  { picks = false } = {},
): Promise<T> {
  const { db, workspace } = c.var;
  // Workspaces are only in D1, so Postgres is asked for the installation's rows.
  const { installationId } = workspace;
  if (!c.env.HISTORY || !installationId || !(await isFlagOn(c, "postgres-reports")))
    return work(d1Source(db, workspace.id));

  const started = Date.now();
  // Loaded only here: the Postgres driver is large, and most requests never need it.
  const { withHistoryDb } = await import("../history/index.ts");
  const d1 = d1Source(db, installationId);
  let usable = true;
  const fallBack = (error: unknown) => {
    if (!usable) return;
    usable = false;
    log.warn("history.report_fell_back", "report read from D1, not the history database", {
      error: rootCause(error),
    });
  };

  let connected = false;
  const run = async (pg: HistoryDb) => {
    connected = true;
    let queries = 0;
    let queryMs = 0;
    // A connection runs one query at a time, and each one's time starts at its turn.
    let last: Promise<unknown> = Promise.resolve();
    const ask = <R>(query: SQL) => {
      const turn = last.then(() => askNow<R>(query));
      last = turn.catch(() => {});
      return turn;
    };
    const askNow = async <R>(query: SQL) => {
      if (!usable) throw new Error("already reading from D1");
      const asked = Date.now();
      const { rows } = await within(started + TIME_LIMIT_MS - asked, () => pg.execute(query));
      queries += 1;
      queryMs += Date.now() - asked;
      return rows as R[];
    };
    const all = async <R>(query: SQL) => {
      if (usable)
        try {
          return await ask<R>(query);
        } catch (error) {
          fallBack(error);
        }
      return d1.all<R>(query);
    };

    const until = started - COPIED_WITHIN_MS;
    const newest = newestRows(installationId, picks ? workspace.id : null, until);
    const [[copied], [written]] = await Promise.all([all<Newest>(newest), d1.all<Newest>(newest)]);
    if (copied!.job !== written!.job) fallBack(new Error("the newest job hasn't been copied"));
    // A run changed since `until` leaves D1's side of this first, so only being behind counts.
    else if (Number(copied!.run) < Number(written!.run))
      fallBack(new Error("the newest run hasn't been copied"));
    else if (copied!.pick !== written!.pick)
      fallBack(new Error("the newest pick hasn't been copied"));

    const answer = await work({ owner: installationId, all });
    if (usable)
      log.info("history.report_read", "report read from the history database", {
        queries,
        queryMs,
      });
    return answer;
  };
  try {
    return await withHistoryDb(c.env.HISTORY, run);
  } catch (error) {
    // Once connected, a failed query was already read again from D1, so this is the report's own.
    if (connected) throw error;
    fallBack(error);
    return work(d1);
  }
}

type Newest = { job: number | null; run: number | null; pick: number | null };

/**
 * When the installation's last job before `until` finished, its last run changed and the workspace's
 * last pick was made:
 * one row of an index each.
 */
const newestRows = (installationId: number, workspaceId: string | null, until: number) => sql`
  select
    (select max(${timing.completedAt}) from ${timing}
      where ${finishedIn(installationId, { from: 0, to: until })}) as job,
    (select max(${workflowRun.githubUpdatedAt}) from ${workflowRun}
      where ${updatedIn(installationId, { from: 0, to: until })}) as run,
    ${
      workspaceId === null
        ? sql`null`
        : sql`(select max(${decision.createdAt}) from ${decision}
            where ${decision.workspaceId} = ${workspaceId} and ${decision.createdAt} < ${until})`
    } as pick`;

async function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  if (ms <= 0) throw new Error("the report ran out of time");
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([work(), late]).finally(() => clearTimeout(timer));
}
