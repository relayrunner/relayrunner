// SQL fragments over job_timing that the reports share: which jobs ran, passed or were picks, their
// run and wait times, and the workspace and window they belong to.
//
// The reports that can read either database (job-source.ts) run the same SQL in SQLite and Postgres,
// so what they use here is written for both: conditions are true or false, never 0 or 1, and labels
// are text only after a cast. docs/history-database.md lists the differences.
import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { schema } from "../db/index.ts";
import { RELAYRUNNER_LABEL } from "../routing/labels.ts";
import { routeLabel } from "../routing/routing.ts";

const table = schema.jobTiming;

/** A finished job's run time, start to finish, in SQL. */
export const DURATION_MS = sql`(case when ${table.completedAt} < ${table.startedAt} then 0
  else ${table.completedAt} - ${table.startedAt} end)`;
/** The minutes GitHub bills a job: its run time rounded up, at least one. */
export const BILLED_MINUTES = sql`(case when ${table.completedAt} <= ${table.startedAt} then 1
  else (${table.completedAt} - ${table.startedAt} + 59999) / 60000 end)`;
/** How long a job waited for a runner, queued to started. Null when either is unknown. */
export const WAIT_MS = sql`(${table.startedAt} - ${table.queuedAt})`;
/** WAIT_MS, but 0 when some clock says the job started before it queued. */
export const WAITED_MS = sql`(case when ${WAIT_MS} < 0 then 0 else ${WAIT_MS} end)`;
/** A failed job whose runner gave up before any of its steps ran. */
export const RUNNER_FAILED = sql`(${table.conclusion} = 'failure' and not ${table.ranSteps})`;

/** A job's `runs-on` labels, as JSON text. */
export const LABELS_TEXT = sql`cast(${table.labels} as text)`;

/**
 * LABELS_TEXT for reports that group jobs by it. Every job on a connected machine has a label of its
 * own (`rr-<route id>`), which says nothing its machine doesn't, so those all get the same one.
 */
export const groupLabels = () => sql`case when ${table.machineId} is not null
    and ${LABELS_TEXT} like ${JSON.stringify([routeLabel("_".repeat(12))])}
  then ${JSON.stringify([routeLabel("0".repeat(12))])} else ${LABELS_TEXT} end`;

/** A pick (`runs-on: relayrunner`): it only routes its run. */
export const PICK = sql`lower(${LABELS_TEXT}) like ${`%"${RELAYRUNNER_LABEL}"%`}`;

/** A job a runner ran: started and not skipped. Cancelled jobs that started count. */
export const RAN_ON_RUNNER = sql`${table.startedAt} is not null and ${table.runnerName} is not null
  and coalesce(${table.conclusion}, '') <> 'skipped'`;

// A job a runner ran, picks left out: they would split every routed run across two environments,
// like on the Usage page; only successes give times.
export const RAN = sql`${RAN_ON_RUNNER} and not ${PICK}`;

/**
 * The route_decision id of the pick that routed a job_timing row, or null: the first pick of the
 * job's run attempt that answered one of its labels, or with no pick in that attempt, of the latest
 * earlier attempt that has one. Reads route_decision_pick_idx.
 *
 * A label is found by its quotes in the labels' JSON text, since the two databases read a JSON list
 * differently. A label with a quote or backslash in it never matches, and no pick answers one.
 */
export const jobRoutingPick = sql`(select d.id from route_decision as d
  where d.repository_id = ${table.repositoryId} and d.run_id = ${table.runId} and d.runner is not null
    and d.run_attempt = (select max(a.run_attempt) from route_decision as a
      where a.repository_id = ${table.repositoryId} and a.run_id = ${table.runId}
        and a.run_attempt <= ${table.runAttempt})
    and replace(lower(${LABELS_TEXT}), '"' || lower(d.runner) || '"', '') <> lower(${LABELS_TEXT})
  order by d.id limit 1)`;

export const OK = sql`(coalesce(${table.conclusion}, '') = 'success')`;
/** A job that failed or timed out. Cancelled jobs are neither this nor OK. */
export const FAILED = sql`(coalesce(${table.conclusion}, '') in ('failure', 'timed_out'))`;

// How long a job waits with no runner before it counts as missed. Shorter waits are left out, since
// a concurrency group or a person cancels those.
export const MISSED_AFTER_MS = 10 * 60_000;

/** A job no runner took: it finished (GitHub gave up, or it was cancelled) after a long wait. */
export const NOT_PICKED_UP = sql`(${table.startedAt} is null or ${table.runnerName} is null)
  and coalesce(${table.conclusion}, '') <> 'skipped' and not ${PICK}
  and ${table.completedAt} - ${table.queuedAt} >= ${MISSED_AFTER_MS}`;

/** How many of a group's jobs `condition` holds for. */
export const countIf = (condition: SQL) => sql`count(case when ${condition} then 1 end)`;

// `completedAt:runMs:waitMs` per successful run, comma separated, as parseSamples reads it.
export const SAMPLES = sql`string_agg(case when ${OK} then ${table.completedAt} || ':'
  || (${table.completedAt} - ${table.startedAt}) || ':'
  || coalesce(cast(${table.startedAt} - ${table.queuedAt} as text), '') end, ',')`;

/** When jobs ran, picks left out: `started:completed` of each on a runner, joined by commas. */
export const SPANS = sql`string_agg(case when not ${PICK} and ${table.startedAt} is not null
  then ${table.startedAt} || ':' || ${table.completedAt} end, ',')`;

/** Whose rows a query reads: a workspace's, by its id, or an installation's, by its number. */
export type JobOwner = string | number;

/**
 * The row's installation (job_timing's unless another column is given) is the owner's. An
 * equality, not `in`: with `in`, SQLite walks the all-workspaces completed_at index for a newest-first
 * list and reads every workspace's jobs in the window.
 */
export function inWorkspace(
  owner: JobOwner,
  installationId: SQLiteColumn | SQL = table.installationId,
): SQL {
  if (typeof owner === "number") return sql`${installationId} = ${owner}`;
  return sql`${installationId} = (
    select ${schema.workspace.installationId} from ${schema.workspace}
    where ${schema.workspace.id} = ${owner})`;
}

/** Before `until` (epoch ms), when the window ends before now. */
export const before = (until?: number) =>
  until === undefined ? sql`` : sql` and ${table.completedAt} < ${until}`;

/** The owner's jobs that finished in a stretch of time, picks and jobs that never ran included. */
export const finishedIn = (owner: JobOwner, { from, to }: { from: number; to?: number }) =>
  sql`${inWorkspace(owner)} and ${table.completedAt} >= ${from}${before(to)}`;

/** The jobs a report counts: the owner's, finished since `since`, run by a runner, not picks. */
export const windowWhere = (owner: JobOwner, since: Date, until?: number) =>
  sql`${finishedIn(owner, { from: since.getTime(), to: until })} and ${RAN}`;

// `test (node 24)` is a leg of matrix job `test`.
export function matrixName(name: string) {
  const at = name.indexOf(" (");
  return at > 0 && name.endsWith(")") ? name.slice(0, at) : null;
}
