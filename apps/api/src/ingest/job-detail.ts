/**
 * job_detail_day (src/db/schema.ts): the job rollup's jobs that a runner ran, per installation, UTC
 * day, repo, workflow, job (matrix legs merged), runner and whether a pick routed them. Built by the
 * job rollup's runs (runJobRollup in src/ingest/job-rollup.ts), a whole day at a time, from
 * job_timing, writing only rows that changed.
 */
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { readJobsByHour } from "../reports/day-reads.ts";
import { environmentFor } from "../reports/environments.ts";
import { d1Source, type JobSource } from "../reports/job-source.ts";
import {
  countIf,
  finishedIn,
  jobRoutingPick,
  LABELS_TEXT,
  matrixName,
  PICK,
} from "../reports/job-sql.ts";
import { repoPrivacy } from "../reports/repo-privacy.ts";
import type { Window } from "../reports/report-window.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { oldestRollupDay } from "./job-rollup-dirty.ts";
import {
  COUNTER_COLUMNS,
  COUNTERS,
  type Counts,
  countsOf,
  labelsOf,
  type Level,
  RAN,
  replaceRows,
} from "./job-rollup-rows.ts";

/** Days job_detail_day keeps. */
export const JOB_DETAIL_DAYS = 90;
/**
 * Rows a day keeps before the rest are summed into one row per runner. A day's rows grow with the
 * distinct jobs a workspace runs, not with how often it runs them, so few workspaces reach it.
 */
export const JOB_DETAIL_ROWS = 2_000;

const detail = schema.jobDetailDay;
const KEYS = [
  "repositoryId",
  "workflow",
  "job",
  "runner",
  "provider",
  "usageType",
  "routed",
] as const;
// A row's representative repo and runner, outside the key.
const SAMPLE = ["repository", "public", "labels", "runnerGroupName"] as const;

/** A job_detail_day row, with `at` for its day (epoch ms). */
export type JobDetailRow = DetailRow;
type DetailRow = Pick<
  typeof detail.$inferSelect,
  (typeof KEYS)[number] | (typeof SAMPLE)[number]
> & { installationId: number; at: number; runs: number | null } & Counts;

/** job_detail_day, for the writer and the reader (src/reports/job-rollup-read.ts). */
export const DETAIL: Level<DetailRow> = {
  table: detail,
  at: detail.day,
  atField: "day",
  keys: KEYS,
  fields: [...SAMPLE, ...COUNTERS, "runs"],
  addedField: "runs",
};

/** The jobs the table holds. */
export const COUNTED = sql`coalesce(${schema.jobTiming.conclusion}, '') <> 'skipped' and not ${PICK} and ${RAN}`;

const keyOf = (row: DetailRow) => JSON.stringify(KEYS.map((key) => row[key]));
const sampleOf = (row: DetailRow) => JSON.stringify(SAMPLE.map((field) => row[field]));

// Rows summed per key. A sum keeps the lowest sample, so it doesn't depend on read order.
function sumRows(rows: DetailRow[]) {
  const sums = new Map<string, DetailRow>();
  for (const row of rows) {
    const id = keyOf(row);
    const sum = sums.get(id);
    if (!sum) {
      sums.set(id, { ...row });
      continue;
    }
    for (const counter of COUNTERS) sum[counter] += row[counter];
    sum.runs = (sum.runs ?? 0) + (row.runs ?? 0);
    if (sampleOf(row) < sampleOf(sum))
      for (const field of SAMPLE) Object.assign(sum, { [field]: row[field] });
  }
  return [...sums.values()];
}

/**
 * The day's rows past JOB_DETAIL_ROWS, the least busy by rounded minutes, summed into one row per
 * runner, provider, usage type and routed flag, with repository_id 0 and an empty workflow, job and
 * repository.
 */
export function capRows(rows: DetailRow[], limit = JOB_DETAIL_ROWS) {
  if (rows.length <= limit) return rows;
  const ranked = [...rows].sort(
    (a, b) =>
      b.roundedMinutes - a.roundedMinutes ||
      b.costMicros - a.costMicros ||
      b.jobs - a.jobs ||
      (keyOf(a) < keyOf(b) ? -1 : 1),
  );
  const rest = ranked
    .slice(limit)
    .map((row) => ({ ...row, repositoryId: 0, workflow: "", job: "", repository: "", public: 0 }));
  return [...ranked.slice(0, limit), ...sumRows(rest)];
}

/**
 * One installation's job_detail_day rows for the jobs that finished in [from, to), a row set per UTC
 * day, from job_timing: what a build writes, and what the rollup's reader reads for days not built
 * yet (src/reports/job-rollup-read.ts).
 *
 * A run counts on its first job to finish, looking back to `runsSince`: a reader passes its window's
 * start, so a run already under way then still counts. `source` is where the jobs are read from.
 */
export async function jobDetailRows(
  db: Db,
  installationId: number,
  from: number,
  to: number,
  {
    runsSince = 0,
    source = d1Source(db, installationId),
  }: { runsSince?: number; source?: JobSource } = {},
): Promise<DetailRow[]> {
  // A few hours at a time when there are many jobs, so webhooks and picks get in between. A run's
  // first job is looked for back to `runsSince`, so it counts in one part only.
  const parts = await readJobsByHour(source, { from, to }, (part) =>
    detailPart(source, installationId, part, runsSince),
  );
  const found = parts.flat();
  const privacy = await repoPrivacy(
    db,
    found.map((row) => row.repositoryId),
  );
  const days = new Map<number, DetailRow[]>();
  for (const row of found) {
    const rows = days.get(row.at) ?? [];
    rows.push({ ...row, public: privacy.get(row.repositoryId) === false ? 1 : 0 });
    days.set(row.at, rows);
  }
  return [...days.values()].flatMap((rows) => capRows(sumRows(rows)));
}

// The jobs that finished in one part of jobDetailRows' range, in rows not yet summed per key.
async function detailPart(
  source: JobSource,
  installationId: number,
  { from, to }: Window,
  runsSince: number,
): Promise<Omit<DetailRow, "public">[]> {
  const t = schema.jobTiming;
  // D1 uses the cross join to look up each job by id. Postgres can join by scanning job_timing
  // again, so give both sides the same indexed range. The earlier-job check still spans parts.
  const finished = finishedIn(source.owner, { from, to });
  const groups = await source.all<
    Counts & {
      repositoryId: number;
      repository: string;
      workflow: string;
      name: string;
      labels: string;
      runnerGroupName: string;
      machineId: string;
      provider: string;
      usageType: number;
      routed: number | boolean;
      day: number;
      runs: number;
    }
  >(sql`
    with found as materialized (
      select ${t.id} as id, ${t.runId} as run, ${jobRoutingPick} as pick, row_number() over (
        partition by ${t.runId} order by ${t.completedAt}, ${t.id}) as nth
      from ${t}
      where ${finished} and ${COUNTED})
    select ${t.repositoryId} as "repositoryId",
      coalesce(${t.workflowName}, '') as workflow,
      ${t.name} as name,
      ${LABELS_TEXT} as labels,
      coalesce(${t.runnerGroupName}, '') as "runnerGroupName",
      coalesce(${t.machineId}, '') as "machineId",
      coalesce(${t.provider}, '') as provider,
      coalesce(${t.usageType}, 0) as "usageType",
      found.pick is not null as routed,
      ${t.completedAt} - ${t.completedAt} % ${sql.raw(String(DAY_MS))} as day,
      min(${t.repositoryFullName}) as repository,
      ${COUNTER_COLUMNS},
      ${countIf(sql`found.nth = 1 and (select 1 from ${t}
        where ${t.runId} = found.run and ${t.completedAt} >= ${runsSince}
          and ${t.completedAt} < ${from} and ${COUNTED} limit 1) is null`)} as runs
    from found cross join ${t}
    where ${t.id} = found.id and ${finished}
    group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`);
  return groups.map((group) => {
    const labels = labelsOf(group.labels);
    return {
      installationId,
      at: Number(group.day),
      repositoryId: Number(group.repositoryId),
      workflow: group.workflow,
      job: matrixName(group.name) ?? group.name,
      runner: environmentFor(labels, group.runnerGroupName || null, group.machineId || null).key,
      provider: group.provider,
      usageType: Number(group.usageType),
      routed: Number(group.routed),
      repository: group.repository,
      // Postgres spaces a list its own way.
      labels: JSON.stringify(labels),
      runnerGroupName: group.runnerGroupName,
      ...countsOf(group),
      runs: Number(group.runs),
    };
  });
}

/**
 * Builds one installation's job_detail_day rows for the UTC day starting at `day`. Refuses a day
 * before the oldest one job_timing holds whole.
 */
export async function rebuildJobDetail(
  db: Db,
  installationId: number,
  day: number,
  now = Date.now(),
) {
  if (day < oldestRollupDay(now)) throw new Error("job_timing no longer holds the whole day");
  const rows = await jobDetailRows(db, installationId, day, day + DAY_MS);
  return replaceRows(db, DETAIL, installationId, day, day + DAY_MS, rows);
}

/** Deletes the installation's job_detail_day days older than JOB_DETAIL_DAYS. */
export async function purgeJobDetail(db: Db, installationId: number, now = Date.now()) {
  const cutoff = utcDay(now) - JOB_DETAIL_DAYS * DAY_MS;
  await db
    .delete(detail)
    .where(sql`${detail.installationId} = ${installationId} and ${detail.day} < ${cutoff}`);
}
