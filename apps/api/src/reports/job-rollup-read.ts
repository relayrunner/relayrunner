/**
 * Reads the shared job rollup (src/ingest/job-rollup.ts) for a range, whatever state it's in. What
 * the rollup has built is read from its tables; the rest is built from job_timing the way the
 * rollup would build it, so a reader gets one row shape and never combines the two itself:
 *
 * - the hours or days after the installation's watermark, which is most of the range while the
 *   rollup backfills, and only the last hour or day once it's caught up;
 * - days marked dirty that the rollup hasn't built again yet.
 *
 * Hours older than JOB_ROLLUP_HOURLY_DAYS come from job_rollup_day, a UTC day a row.
 *
 * Those rows are whole hours. settledJobRollup and settledJobDetail hold to the millisecond the jobs a
 * query over job_timing would: the hours or days a window starts or ends inside, and those the rollup
 * can still build again, are built from job_timing. A report that sums in SQL splits the two itself, by
 * unsettledStretches (src/reports/routed-jobs.ts).
 */
import type { Environment } from "@relayrunner/api-types";
import { providerOfEnvironment } from "@relayrunner/providers";
import { type SQL, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { DETAIL, jobDetailRows, type JobDetailRow } from "../ingest/job-detail.ts";
import {
  DAILY,
  HOURLY,
  JOB_ROLLUP_HOURLY_DAYS,
  jobRollupRows,
  type JobRollupRow,
} from "../ingest/job-rollup.ts";
import { ROLLUP_REBUILD_HOURS } from "../ingest/job-rollup-dirty.ts";
import { labelsOf, type Level, type Row, selectRows } from "../ingest/job-rollup-rows.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { DAY_MS, HOUR_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";
import { environmentFor, MACHINE } from "./environments.ts";
import type { JobSource } from "./job-source.ts";
import type { Window } from "./report-window.ts";

const state = schema.jobRollupState;

interface Watermarks {
  // Every hour before this is built; every UTC day of job_detail_day before `detail`.
  hours: number;
  detail: number;
  // Days built before the jobs in them changed, still to build again.
  dirty: Set<number>;
}

async function watermarks(db: Db, installationId: number): Promise<Watermarks> {
  const [row] = await db
    .select({
      builtThrough: sql<number>`${state.builtThrough}`,
      detailBuiltThrough: sql<number | null>`${state.detailBuiltThrough}`,
      dirtyDays: state.dirtyDays,
    })
    .from(state)
    .where(sql`${state.installationId} = ${installationId}`);
  // Nothing built yet: every row comes from job_timing.
  if (!row) return { hours: -Infinity, detail: -Infinity, dirty: new Set() };
  return {
    hours: Number(row.builtThrough),
    detail: Number(row.detailBuiltThrough ?? -Infinity),
    dirty: new Set(row.dirtyDays),
  };
}

/**
 * The stretches of [from, to) to build from job_timing: from the watermark on, and each dirty day
 * before it.
 */
function rawStretches(from: number, to: number, through: number, dirty: Set<number>) {
  const stretches: [number, number][] = [];
  for (const day of [...dirty].sort((a, b) => a - b)) {
    const start = Math.max(from, day);
    const end = Math.min(to, through, day + DAY_MS);
    if (start < end) stretches.push([start, end]);
  }
  if (Math.max(from, through) < to) stretches.push([Math.max(from, through), to]);
  return stretches;
}

/**
 * One installation's rollup rows (job_rollup_hour's shape) for the jobs that finished in [from,
 * to), every `ran` and step. `from` is taken to its hour; past JOB_ROLLUP_HOURLY_DAYS, rows are whole
 * UTC days, taken when most of the day is in the range. Single jobs are read from
 * `source`, here and in readJobDetail.
 */
export async function readJobRollup(
  db: Db,
  installationId: number,
  from: number,
  to: number,
  now: number,
  source: JobSource,
): Promise<JobRollupRow[]> {
  const start = Math.floor(from / HOUR_MS) * HOUR_MS;
  const { hours: through, dirty } = await watermarks(db, installationId);
  const built = Math.min(to, through);
  const cutoff = utcDay(now) - JOB_ROLLUP_HOURLY_DAYS * DAY_MS;
  const [hourRows, dayRows] = await Promise.all([
    start < built ? selectRows(db, HOURLY, installationId, start, built) : [],
    start < Math.min(built, cutoff)
      ? selectRows(db, DAILY, installationId, utcDay(start + DAY_MS / 2), Math.min(built, cutoff))
      : [],
  ]);
  // A day compaction has moved, or is moving, is read from job_rollup_day alone.
  const compacted = new Set(dayRows.map((row) => row.at));
  const rows = [
    ...dayRows.filter((row) => !dirty.has(row.at)),
    ...hourRows.filter((row) => !compacted.has(utcDay(row.at)) && !dirty.has(utcDay(row.at))),
  ];
  for (const [a, b] of rawStretches(start, to, through, dirty))
    rows.push(...(await jobRollupRows(db, installationId, a, b, source)));
  return rows;
}

/**
 * The stretches from `from` on whose jobs a reader takes from job_timing for exact totals, as
 * disjoint [start, end) pairs in order; job_rollup_hour holds every other hour whole. They are the
 * hours the rollup hasn't built or will build again (a job can finish in one and be recorded after
 * it was built), its dirty days, and the hours that `edges` (where the reader's windows start and
 * end) fall inside.
 */
export async function unsettledStretches(
  db: Db,
  installationId: number,
  from: number,
  edges: number[],
) {
  const { hours, dirty } = await watermarks(db, installationId);
  return stretchesAround(from, edges, HOUR_MS, settledHours(hours), dirty);
}

// The hours a run of the rollup won't build again.
const settledHours = (through: number) => through - ROLLUP_REBUILD_HOURS * HOUR_MS;

// rawStretches from `from` on, with the units (hours or UTC days) that `edges` fall inside, merged.
function stretchesAround(
  from: number,
  edges: number[],
  unitMs: number,
  through: number,
  dirty: Set<number>,
) {
  const stretches = rawStretches(from, Number.MAX_SAFE_INTEGER, through, dirty);
  for (const edge of edges) {
    const start = edge - (edge % unitMs);
    if (start !== edge && start >= from) stretches.push([start, start + unitMs]);
  }
  const merged: [number, number][] = [];
  for (const [start, end] of stretches.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

// The rows of a level for exactly the jobs that finished in the window: the units it holds whole, and
// `build`'s rows for the stretches it doesn't. A unit the window starts inside is timed at its start.
async function settledRows<R extends Row>(
  db: Db,
  level: Level<R>,
  installationId: number,
  { from, to }: Window,
  unitMs: number,
  stretches: [number, number][],
  build: (from: number, to: number) => Promise<R[]>,
  where?: SQL,
): Promise<R[]> {
  const start = from - (from % unitMs);
  const unsettled = (at: number) => stretches.some(([a, b]) => at >= a && at < b);
  // The last stretch runs on past the window: the table holds nothing settled from its start on.
  const settledTo = Math.min(to, stretches.at(-1)?.[0] ?? to);
  const rows = (
    start < settledTo ? await selectRows(db, level, installationId, start, settledTo, where) : []
  ).filter((row) => !unsettled(row.at));
  // One after another, so webhooks get in between.
  for (const [a, b] of stretches) {
    const part = { from: Math.max(a, from), to: Math.min(b, to) };
    if (part.from >= part.to) continue;
    for (const row of await build(part.from, part.to))
      rows.push({ ...row, at: Math.max(row.at, part.from) });
  }
  return rows;
}

/**
 * One installation's rollup rows, an hour each, for exactly the jobs that finished in the window,
 * every `ran` and step. The window starts within JOB_ROLLUP_HOURLY_DAYS. Single jobs are read from
 * `source`, D1 when there is none.
 */
export async function settledJobRollup(
  db: Db,
  installationId: number,
  window: Window,
  source?: JobSource,
) {
  const { hours, dirty } = await watermarks(db, installationId);
  const { from, to } = window;
  const start = from - (from % HOUR_MS);
  const stretches = stretchesAround(start, [from, to], HOUR_MS, settledHours(hours), dirty);
  return settledRows(db, HOURLY, installationId, window, HOUR_MS, stretches, (a, b) =>
    jobRollupRows(db, installationId, a, b, source),
  );
}

/**
 * One installation's job_detail_day rows, a UTC day each, for exactly the jobs that finished in the
 * window. A day's least busy jobs can be in rows with repository 0 and no names (capRows). With
 * `runs`, every row has its runs: a day built without them is read from job_timing. With `workflow`,
 * only that workflow's rows and the ones without names. Single jobs are read from `source`, D1 when
 * there is none.
 */
export async function settledJobDetail(
  db: Db,
  installationId: number,
  window: Window,
  {
    runs = false,
    workflow,
    source,
  }: { runs?: boolean; workflow?: string; source?: JobSource } = {},
) {
  const { detail, dirty } = await watermarks(db, installationId);
  const { from, to } = window;
  const stretches = stretchesAround(utcDay(from), [from, to], DAY_MS, detail, dirty);
  const asked = (row: JobDetailRow) => !workflow || !row.repositoryId || row.workflow === workflow;
  const build = async (a: number, b: number) =>
    (await jobDetailRows(db, installationId, a, b, { runsSince: from, source })).filter(asked);
  const { workflow: named, repositoryId } = schema.jobDetailDay;
  // As `asked` decides it, so D1 doesn't send every workflow's rows.
  const where = workflow ? sql`(${named} = ${workflow} or ${repositoryId} = 0)` : undefined;
  const rows = await settledRows(
    db,
    DETAIL,
    installationId,
    window,
    DAY_MS,
    stretches,
    build,
    where,
  );
  if (!runs) return rows;
  const unfilled = new Set(rows.filter((row) => row.runs === null).map((row) => row.at));
  const filled = rows.filter((row) => !unfilled.has(row.at));
  for (const day of unfilled) filled.push(...(await build(day, day + DAY_MS)));
  return filled;
}

/** The installation a workspace's jobs are on, or null when it has none. */
export async function installationOf(db: Db, workspaceId: string) {
  const [row] = await db
    .select({ id: schema.workspace.installationId })
    .from(schema.workspace)
    .where(sql`${schema.workspace.id} = ${workspaceId}`);
  return row?.id ?? null;
}

/** What ran a rollup row's jobs, from the row's sample of their labels. */
export interface RowRunner {
  labels: string[];
  runnerGroupName: string | null;
  machineId: string | null;
  env: Environment;
  provider: string;
}

/** Reads rollup rows' runners. Label sets repeat across rows, so each is read once. */
export function rowRunners() {
  const seen = new Map<string, RowRunner>();
  return (row: Pick<JobRollupRow, "runner" | "labels" | "runnerGroupName">): RowRunner => {
    const id = `${row.runner}\0${row.labels}\0${row.runnerGroupName}`;
    let runner = seen.get(id);
    if (!runner) {
      const labels = labelsOf(row.labels);
      const runnerGroupName = row.runnerGroupName || null;
      const machineId = row.runner.startsWith(MACHINE) ? row.runner.slice(MACHINE.length) : null;
      const env = environmentFor(labels, runnerGroupName, machineId);
      const provider = providerOfEnvironment(env.key, isCatalogProvider);
      runner = { labels, runnerGroupName, machineId, env, provider };
      seen.set(id, runner);
    }
    return runner;
  };
}

/**
 * One installation's job_detail_day rows for the jobs that finished in [from, to), a UTC day a
 * row: the days most of which are in the range, through the day `to` falls in.
 */
export async function readJobDetail(
  db: Db,
  installationId: number,
  from: number,
  to: number,
  source: JobSource,
): Promise<JobDetailRow[]> {
  const start = utcDay(from + DAY_MS / 2);
  const { detail: through, dirty } = await watermarks(db, installationId);
  // Built days most of which are before `to`.
  const built = Math.min(through, utcDay(to - DAY_MS / 2) + DAY_MS);
  const rows =
    start < built
      ? (await selectRows(db, DETAIL, installationId, start, built)).filter(
          (row) => !dirty.has(row.at),
        )
      : [];
  for (const [a, b] of rawStretches(start, to, through, dirty))
    rows.push(...(await jobDetailRows(db, installationId, a, b, { source })));
  return rows;
}

/**
 * The oldest moment an installation's rollup has jobs for: job_timing's retention, or further back
 * once job_rollup_day holds older days. A trend before it would compare with jobs that are gone.
 */
export async function rollupReachesBack(db: Db, installationId: number, now = Date.now()) {
  const [row] = await db.all<{ day: number | null; hour: number | null }>(sql`
    select
      (select min(${schema.jobRollupDay.day}) from ${schema.jobRollupDay}
        where ${schema.jobRollupDay.installationId} = ${installationId}) as day,
      (select min(${schema.jobRollupHour.hour}) from ${schema.jobRollupHour}
        where ${schema.jobRollupHour.installationId} = ${installationId}) as hour`);
  const held = [row?.day, row?.hour].filter((at) => at != null).map(Number);
  return Math.min(now - RAW_RETENTION_DAYS * DAY_MS, ...held);
}
