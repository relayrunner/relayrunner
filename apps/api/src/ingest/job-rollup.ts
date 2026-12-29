/**
 * The shared job rollup (job_rollup_hour, job_rollup_day and job_rollup_state in src/db/schema.ts):
 * every finished job that wasn't skipped and isn't a pick, summed per installation, UTC hour, runner
 * environment (environmentFor), route step and whether a runner ran it, with histograms of run and wait times
 * (src/ingest/job-histogram.ts).
 *
 * Each installation's rows are built by its `job-rollup` installation task, queued hourly by
 * enqueueJobRollups, and queued again about a minute later by a run still backfilling (jobRollupTask).
 * A run does at most this much, so it stays small however long an installation waited:
 *
 * 1. Builds forward from built_through to the end of its UTC day, or to the current hour today (a
 *    new installation starts at the oldest day job_timing holds whole, so this is the backfill, a
 *    day per run), plus the ROLLUP_REBUILD_HOURS before it again for jobs that finish a little late.
 * 2. Builds the next whole UTC day of job_detail_day (src/ingest/job-detail.ts), the same jobs per
 *    repo, workflow and job, a little behind the hours.
 * 3. Builds one dirty day again (src/ingest/job-rollup-dirty.ts), at both grains: a day whose jobs
 *    changed after it was built.
 * 4. Moves the oldest day of hours older than JOB_ROLLUP_HOURLY_DAYS into job_rollup_day, and
 *    deletes job_detail_day's days past JOB_DETAIL_DAYS.
 * 5. Saves the next day of job_report_day and deletes its old ones (src/ingest/job-report-days.ts).
 *
 * job_rollup_day outlives the installation (src/db/schema.ts): jobRollupFlush writes everything the
 * rollup would hold into it, for the batch that deletes the installation.
 *
 * A build reads the range's jobs from job_timing and writes only rows that changed, deleting rows
 * no job is left in. It never builds a day job_timing no longer holds, since it would find no jobs
 * there and delete good rows.
 */
import { type SQL, sql } from "drizzle-orm";
import { jsonColumn, numbersIn } from "../db/values.ts";
import { type Db, createDb, isMissingColumn, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { enqueueInstallationTasks } from "../github/installation-queue.ts";
import {
  DURATION_MS,
  finishedIn,
  jobRoutingPick,
  LABELS_TEXT,
  OK,
  PICK,
  WAITED_MS,
} from "../reports/job-sql.ts";
import { d1Source } from "../reports/job-source.ts";
import { repoPrivacy } from "../reports/repo-privacy.ts";
import { environmentFor } from "../reports/environments.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { addHistogram, type Histogram, histogramOf } from "./job-histogram.ts";
import { purgeJobDetail, rebuildJobDetail } from "./job-detail.ts";
import { resaveReportDay, saveNextReportDays } from "./job-report-days.ts";
import {
  lastMarked,
  NOT_A_MARK,
  oldestRollupDay,
  ROLLUP_REBUILD_HOURS,
} from "./job-rollup-dirty.ts";
import {
  COUNTER_COLUMNS,
  COUNTERS,
  type Counts,
  countsOf,
  labelsOf,
  type Level,
  QUEUED,
  RAN,
  replaceRows,
  selectRows,
} from "./job-rollup-rows.ts";

const hourly = schema.jobRollupHour;
const daily = schema.jobRollupDay;
const state = schema.jobRollupState;

/** The UTC hour the hourly cron marks the last days dirty, as a safety net. */
export const JOB_ROLLUP_DIRTY_HOUR = 2;
/** Days of hours kept before a day moves to job_rollup_day. */
export const JOB_ROLLUP_HOURLY_DAYS = 90;
// Queued tasks are spread over this many seconds, as signals' are.
const SPREAD_SECONDS = 20 * 60;
// While an installation backfills, the next day waits a minute on average, so the backfill of every
// installation at once (after a deploy) reads job_timing over about an hour instead of in a burst
// that holds up webhook writes. D1 runs one query at a time. The wait is random: with a fixed one,
// tasks that once ran together (after a stall or a shared retry) would run together every minute.
const CATCH_UP_DELAY_SECONDS = { min: 30, max: 90 };
// A refill of job_detail_day's runs builds this many days per hourly run, for this many installations.
// The busiest installation's day takes D1 about half a second, so few of them go one after another.
const RUNS_REFILL = { days: 5, installations: 60 };
const KEYS = ["runner", "provider", "usageType", "public", "step", "ran"] as const;
const HISTOGRAMS = ["okRunHist", "otherRunHist", "waitHist"] as const;
// A row's representative runner, outside the key (src/db/schema.ts).
const SAMPLE = ["labels", "runnerGroupName"] as const;

type Key = Pick<typeof hourly.$inferSelect, (typeof KEYS)[number] | (typeof SAMPLE)[number]>;
type Histograms = Record<(typeof HISTOGRAMS)[number], Histogram>;
/** A row of either level: the key, `at` (the hour or the day, epoch ms) and its measures. */
type RollupRow = Key & { installationId: number; at: number } & Counts & Histograms;
/** A job_rollup_hour or job_rollup_day row, with `at` for its hour or day (epoch ms). */
export type JobRollupRow = RollupRow;
type Head = Omit<RollupRow, keyof Counts | keyof Histograms>;

const keyOf = (row: Head) =>
  JSON.stringify([row.installationId, row.at, ...KEYS.map((key) => row[key])]);

const emptyRow = (head: Head): RollupRow => ({
  ...head,
  ...(Object.fromEntries(COUNTERS.map((c) => [c, 0])) as Counts),
  okRunHist: {},
  otherRunHist: {},
  waitHist: {},
});

const sampleOf = (row: Key) => JSON.stringify(SAMPLE.map((field) => row[field]));

// Adds `from` into `into`, which keeps the lower of the two samples, so a row's sample doesn't
// depend on the order its jobs were read in.
function addRow(into: RollupRow, from: RollupRow) {
  for (const counter of COUNTERS) into[counter] += from[counter];
  for (const histogram of HISTOGRAMS) addHistogram(into[histogram], from[histogram]);
  if (sampleOf(from) < sampleOf(into)) for (const field of SAMPLE) into[field] = from[field];
}

// Rows summed per key, at the time `at` gives each.
function sumRows(rows: RollupRow[], at: (row: RollupRow) => number = (row) => row.at) {
  const sums = new Map<string, RollupRow>();
  for (const row of rows) {
    const head = { ...row, at: at(row) };
    const id = keyOf(head);
    const sum = sums.get(id) ?? emptyRow(head);
    addRow(sum, row);
    sums.set(id, sum);
  }
  return [...sums.values()];
}

const FIELDS = [...SAMPLE, ...COUNTERS, ...HISTOGRAMS] as const;
/** job_rollup_hour and job_rollup_day, for the writer and the reader (src/reports/job-rollup-read.ts). */
export const HOURLY: Level<RollupRow> = {
  table: hourly,
  at: hourly.hour,
  atField: "hour",
  keys: KEYS,
  fields: FIELDS,
};
export const DAILY: Level<RollupRow> = {
  table: daily,
  at: daily.day,
  atField: "day",
  keys: KEYS,
  fields: FIELDS,
};

// Hour rows summed per UTC day.
const toDays = (rows: RollupRow[]) => sumRows(rows, (row) => utcDay(row.at));

// The ms values of the jobs `condition` holds for, in one text, and that text as numbers.
const listOf = (condition: SQL, ms: SQL) =>
  sql`string_agg(case when ${condition} then cast(${ms} as text) end, ',')`;
const times = (list: string | null) => (list ? list.split(",").map(Number) : []);

/**
 * One installation's jobs that finished in [from, to), summed per hour and rollup key. SQL sums
 * them per hour and job_timing's runner columns, and lists each group's times, which are counted
 * into histograms here. Reads job_timing_installation_idx and each job's pick by key, from `source`.
 */
export async function jobRollupRows(
  db: Db,
  installationId: number,
  from: number,
  to: number,
  source = d1Source(db, installationId),
): Promise<RollupRow[]> {
  const t = schema.jobTiming;
  const groups = await source.all<
    Omit<Key, "runner" | "public"> &
      Counts & {
        repositoryId: number;
        machineId: string;
        hour: number;
        okRuns: string | null;
        otherRuns: string | null;
        waits: string | null;
      }
  >(sql`
    select ${t.completedAt} - ${t.completedAt} % ${sql.raw(String(HOUR_MS))} as hour,
      ${LABELS_TEXT} as labels,
      coalesce(${t.runnerGroupName}, '') as "runnerGroupName",
      coalesce(${t.machineId}, '') as "machineId",
      coalesce(${t.provider}, '') as provider,
      coalesce(${t.usageType}, 0) as "usageType",
      ${t.repositoryId} as "repositoryId",
      case when rd.id is null then '' else coalesce(rd.step, 'unknown') end as step,
      ${RAN} as ran,
      ${COUNTER_COLUMNS},
      ${listOf(sql`${RAN} and ${OK}`, DURATION_MS)} as "okRuns",
      ${listOf(sql`${RAN} and not ${OK}`, DURATION_MS)} as "otherRuns",
      ${listOf(sql`${RAN} and ${QUEUED}`, WAITED_MS)} as waits
    from ${t}
      left join route_decision as rd on rd.id = ${jobRoutingPick}
    where ${finishedIn(source.owner, { from, to })}
      and coalesce(${t.conclusion}, '') <> 'skipped' and not ${PICK}
    group by 1, 2, 3, 4, 5, 6, 7, 8, 9`);
  const privacy = await repoPrivacy(
    db,
    groups.map((row) => row.repositoryId),
  );
  // Groups whose repos or labels differ can share a runner (each machine-routed job has its own
  // labels): summed into one row per runner here.
  return sumRows(
    groups.map((group) => {
      const labels = labelsOf(group.labels);
      return {
        installationId,
        at: Number(group.hour),
        runner: environmentFor(labels, group.runnerGroupName || null, group.machineId || null).key,
        // Postgres spaces a list its own way.
        labels: JSON.stringify(labels),
        runnerGroupName: group.runnerGroupName,
        provider: group.provider,
        usageType: Number(group.usageType),
        public: privacy.get(group.repositoryId) === false ? 1 : 0,
        step: group.step,
        ran: Number(group.ran),
        ...countsOf(group),
        okRunHist: histogramOf(times(group.okRuns)),
        otherRunHist: histogramOf(times(group.otherRuns)),
        waitHist: histogramOf(times(group.waits)),
      };
    }),
  );
}

/**
 * Builds one installation's job_rollup_hour rows for [from, to), whole hours, from job_timing.
 * Refuses a range that starts before the oldest day job_timing holds whole.
 */
export async function rebuildJobRollup(
  db: Db,
  installationId: number,
  from: number,
  to: number,
  now = Date.now(),
) {
  if (from < oldestRollupDay(now)) throw new Error("job_timing no longer holds the whole range");
  const rows = await jobRollupRows(db, installationId, from, to);
  return replaceRows(db, HOURLY, installationId, from, to, rows);
}

/**
 * Moves the installation's oldest day of job_rollup_hour older than JOB_ROLLUP_HOURLY_DAYS into
 * job_rollup_day. The day's rows are set from its hours, never added to, then the hours deleted,
 * so a run that stops halfway is finished by the next. Returns the day moved, or null.
 */
export async function compactJobRollup(db: Db, installationId: number, now = Date.now()) {
  const cutoff = utcDay(now) - JOB_ROLLUP_HOURLY_DAYS * DAY_MS;
  const [oldest] = await db
    .select({ hour: sql<number | null>`min(${hourly.hour})` })
    .from(hourly)
    .where(sql`${hourly.installationId} = ${installationId} and ${hourly.hour} < ${cutoff}`);
  if (oldest?.hour == null) return null;
  const day = utcDay(Number(oldest.hour));
  const hours = await selectRows(db, HOURLY, installationId, day, day + DAY_MS);
  const account = await accountOf(db, installationId);
  if (account === null) return null;
  await replaceRows(db, DAILY, installationId, day, day + DAY_MS, toDays(hours), {
    githubAccountId: account,
  });
  await db.delete(hourly).where(
    sql`${hourly.installationId} = ${installationId} and ${hourly.hour} >= ${day}
        and ${hourly.hour} < ${day + DAY_MS}`,
  );
  return day;
}

// The installation's GitHub account id, or null once it's gone.
async function accountOf(db: Db, installationId: number) {
  const [row] = await db
    .select({ accountId: schema.githubInstallation.accountId })
    .from(schema.githubInstallation)
    .where(sql`${schema.githubInstallation.id} = ${installationId}`);
  return row ? row.accountId : null;
}

// Rows per statement when a flush writes job_rollup_day, as one JSON array each.
const FLUSH_ROWS = 100;
const DAY_FIELDS = [
  "installationId",
  "githubAccountId",
  "day",
  ...KEYS,
  ...SAMPLE,
  ...COUNTERS,
  ...HISTOGRAMS,
] as const;
const DAY_COLUMNS = DAY_FIELDS.map((field) => daily[field]);
const FLUSH_SQL = `insert into job_rollup_day (${DAY_COLUMNS.map((c) => c.name).join(", ")})
  select ${DAY_COLUMNS.map((c, i) => jsonColumn(`json_extract(value, '$[${i}]')`, c)).join(", ")}
  from json_each(?1) where exists (select 1 from workspace where installation_id = ?2)
  on conflict (${[daily.installationId, daily.day, ...KEYS.map((key) => daily[key])]
    .map((c) => c.name)
    .join(", ")})
  do update set ${[
    daily.githubAccountId,
    ...SAMPLE.map((s) => daily[s]),
    ...COUNTERS.map((c) => daily[c]),
    ...HISTOGRAMS.map((h) => daily[h]),
  ]
    .map((c) => `${c.name} = excluded.${c.name}`)
    .join(", ")}`;

/**
 * Statements that write everything the installation's rollup would hold into job_rollup_day, for
 * the batch that deletes its workspace (src/operator/admin-delete.ts), so its spend history
 * outlives it like cost_day's. Days job_timing still holds and the rollup hasn't built, or has
 * marked dirty, are read from job_timing; the other days from job_rollup_hour. Each day's rows are
 * set, never added to, so the flush can run again. It writes nothing once the workspace is gone:
 * another delete saved them, and what this one read may already be missing jobs.
 */
export async function jobRollupFlush(
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<D1PreparedStatement[]> {
  try {
    return await flushStatements(db, installationId, now);
  } catch (error) {
    // A deploy ahead of its migration: there's no rollup to keep yet.
    if (isMissingTable(error)) return [];
    throw error;
  }
}

async function flushStatements(db: Db, installationId: number, now: number) {
  const account = await accountOf(db, installationId);
  if (account === null) return [];
  const t = schema.jobTiming;
  const [[oldest], [current]] = await Promise.all([
    db
      .select({ at: sql<number | null>`min(${t.completedAt})` })
      .from(t)
      .where(sql`${t.installationId} = ${installationId}`),
    db
      .select({ builtThrough: sql<number>`${state.builtThrough}`, dirtyDays: state.dirtyDays })
      .from(state)
      .where(sql`${state.installationId} = ${installationId}`),
  ]);
  // job_timing drops whole days, so every day from its oldest one on is whole.
  const rawFrom = oldest?.at == null ? Infinity : utcDay(Number(oldest.at));
  const today = utcDay(now);
  const fromRaw = new Set(current ? current.dirtyDays.filter((day) => day >= rawFrom) : []);
  const unbuilt = current
    ? Math.max(rawFrom, utcDay(Number(current.builtThrough) - ROLLUP_REBUILD_HOURS * HOUR_MS))
    : rawFrom;
  for (let day = unbuilt; day <= today; day += DAY_MS) fromRaw.add(day);
  const rows: RollupRow[] = [];
  for (const day of fromRaw)
    rows.push(...(await jobRollupRows(db, installationId, day, day + DAY_MS)));
  const hours = await selectRows(db, HOURLY, installationId, 0, Number.MAX_SAFE_INTEGER);
  rows.push(...hours.filter((row) => !fromRaw.has(utcDay(row.at))));
  const days = toDays(rows).map((row) =>
    DAY_FIELDS.map((field) =>
      field === "githubAccountId" ? account : field === "day" ? row.at : row[field],
    ),
  );
  const statements: D1PreparedStatement[] = [];
  for (let start = 0; start < days.length; start += FLUSH_ROWS)
    statements.push(
      db.$client
        .prepare(FLUSH_SQL)
        .bind(JSON.stringify(days.slice(start, start + FLUSH_ROWS)), installationId),
    );
  return statements;
}

/**
 * One run of an installation's rollup: builds forward from built_through (a day at a time while
 * behind today), builds the next day of job_detail_day, builds one dirty day again, compacts one
 * old day, purges job_detail_day's old days and saves the next day of job_report_day. Returns
 * whether days are still to build. Dirty days wait for the hourly runs.
 */
export async function runJobRollup(
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<boolean> {
  const floor = oldestRollupDay(now);
  await db
    .insert(state)
    .values({ installationId, builtThrough: new Date(floor), detailRunsFrom: new Date(floor) })
    .onConflictDoNothing();
  const [current] = await db
    .select({
      builtThrough: sql<number>`${state.builtThrough}`,
      detailBuiltThrough: sql<number | null>`${state.detailBuiltThrough}`,
      dirtyDays: state.dirtyDays,
    })
    .from(state)
    .where(sql`${state.installationId} = ${installationId}`);
  if (!current) return false;
  const today = utcDay(now);
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
  // An installation idle past job_timing's retention starts again from what it still holds.
  let built = Math.min(Math.max(Number(current.builtThrough), floor), hour);
  // To the end of built_through's day, and never past the current hour: hours marked built before
  // they happen would stay empty.
  const to = Math.min(utcDay(built) + DAY_MS, hour);
  await rebuildJobRollup(
    db,
    installationId,
    Math.max(floor, built - ROLLUP_REBUILD_HOURS * HOUR_MS),
    to,
    now,
  );
  built = to;
  // max(): a task retried alongside another never moves it back.
  await db
    .update(state)
    .set({ ...NOT_A_MARK, builtThrough: sql`max(${state.builtThrough}, ${built})` })
    .where(sql`${state.installationId} = ${installationId}`);

  // job_detail_day builds whole UTC days, one a run, once the hours they end in are built and past
  // the ROLLUP_REBUILD_HOURS that are built again on every run: from then on, a write to the day's
  // jobs marks it dirty (src/ingest/job-rollup-dirty.ts).
  const detailTo = Math.min(today, utcDay(built - ROLLUP_REBUILD_HOURS * HOUR_MS));
  let detail = Math.max(Number(current.detailBuiltThrough ?? floor), floor);
  if (detail < detailTo) {
    await rebuildJobDetail(db, installationId, detail, now);
    detail += DAY_MS;
    await db
      .update(state)
      .set({
        ...NOT_A_MARK,
        detailBuiltThrough: sql`max(coalesce(${state.detailBuiltThrough}, 0), ${detail})`,
      })
      .where(sql`${state.installationId} = ${installationId}`);
  }

  // The newest dirty day first. It stays marked until it's built, and after that if a write marked a
  // day meanwhile. Days job_timing no longer holds whole are dropped.
  const [day] = current.dirtyDays.filter((d) => d >= floor && d < built).sort((a, b) => b - a);
  if (day !== undefined || current.dirtyDays.some((d) => d < floor)) {
    const marked = await lastMarked(db, installationId);
    if (day !== undefined) {
      await rebuildJobRollup(db, installationId, day, Math.min(day + DAY_MS, built), now);
      if (day < detail) await rebuildJobDetail(db, installationId, day, now);
      await resaveReportDay(db, installationId, day, detailTo);
    }
    await db
      .update(state)
      .set({
        ...NOT_A_MARK,
        dirtyDays: sql`(select json_group_array(value)
          from ${numbersIn(state.dirtyDays)} as dirty
          where value >= ${floor}
            and not (value = ${day ?? -1} and ${state.updatedAt} is not distinct from ${marked}))`,
      })
      .where(sql`${state.installationId} = ${installationId}`);
  }

  await compactJobRollup(db, installationId, now);
  await purgeJobDetail(db, installationId, now);
  const saving = await saveNextReportDays(db, installationId, floor, detailTo);
  return built < today || detail < detailTo || saving;
}

/**
 * Fills the runs of an installation's next `days` days of job_detail_day that were built without them,
 * newest first, back to the oldest day job_timing holds whole. Readers count an unfilled day's runs
 * from job_timing, and detail_built_through stays where it is, so nothing else reads differently.
 * TODO: remove once no installation's detail_runs_from is null or after its oldest day.
 */
export async function refillDetailRuns(
  db: Db,
  installationId: number,
  now = Date.now(),
  days = RUNS_REFILL.days,
) {
  const floor = oldestRollupDay(now);
  const [current] = await db
    .select({
      from: sql<number | null>`coalesce(${state.detailRunsFrom}, ${state.detailBuiltThrough})`,
    })
    .from(state)
    .where(sql`${state.installationId} = ${installationId}`);
  if (current?.from == null) return;
  let from = Number(current.from);
  for (let built = 0; built < days && from > floor; built++) {
    from -= DAY_MS;
    await rebuildJobDetail(db, installationId, from, now);
    await db
      .update(state)
      .set({
        ...NOT_A_MARK,
        detailRunsFrom: sql`min(coalesce(${state.detailRunsFrom}, ${from}), ${from})`,
      })
      .where(sql`${state.installationId} = ${installationId}`);
  }
}

/**
 * The `job-rollup` installation task. A run that is still backfilling queues the next one
 * CATCH_UP_DELAY_SECONDS later instead of waiting for the hourly cron, so a new installation's
 * 61-day backfill takes about an hour, a day per run. With `refillRuns`, it also runs refillDetailRuns.
 */
export async function jobRollupTask(env: Env, installationId: number, refillRuns = false) {
  const db = createDb(env.DB);
  const behind = await runJobRollup(db, installationId);
  if (refillRuns) await refillDetailRuns(db, installationId);
  if (!behind) return;
  const { min, max } = CATCH_UP_DELAY_SECONDS;
  await env.INSTALLATION_TASKS.send(
    { kind: "job-rollup", installationId },
    { delaySeconds: min + Math.floor(Math.random() * (max - min + 1)) },
  );
}

/**
 * Queues a `job-rollup` task for each installation a workspace uses that has work: no rollup yet,
 * dirty days, a built_through behind today, or a job finished since the hours it last built. The
 * first few still without job_detail_day's older runs refill them too.
 */
export async function enqueueJobRollups(env: Env, now = Date.now()) {
  const db = createDb(env.DB);
  const installation = schema.githubInstallation;
  const t = schema.jobTiming;
  const unfilled = sql`(${state.detailBuiltThrough} is not null
    and coalesce(${state.detailRunsFrom}, ${state.detailBuiltThrough}) > ${oldestRollupDay(now)})`;
  const rows = await db
    .all<{ id: number; unfilled: number }>(
      sql`
    select ${installation.id} as id, coalesce(${unfilled}, false) as unfilled from ${installation}
      left join ${state} on ${state.installationId} = ${installation.id}
    where ${installation.suspendedAt} is null
      and exists (select 1 from ${schema.workspace}
        where ${schema.workspace.installationId} = ${installation.id})
      and (${state.installationId} is null or ${unfilled} or ${state.dirtyDays} <> '[]'
        or ${state.builtThrough} < ${utcDay(now)}
        or coalesce(${state.detailBuiltThrough}, 0)
          < ${utcDay(now - ROLLUP_REBUILD_HOURS * HOUR_MS)}
        or exists (select 1 from ${t} where ${t.installationId} = ${installation.id}
          and ${t.completedAt} >= ${state.builtThrough} - ${ROLLUP_REBUILD_HOURS * HOUR_MS}))
    order by ${installation.id}`,
    )
    // A deploy ahead of its migration: nothing to build until the tables exist.
    .catch((error: unknown) => {
      if (isMissingTable(error) || isMissingColumn(error)) return [];
      throw error;
    });
  const refilling = new Set(
    rows
      .filter((row) => row.unfilled)
      .slice(0, RUNS_REFILL.installations)
      .map(({ id }) => id),
  );
  await enqueueInstallationTasks(
    env,
    rows.map(({ id }) => ({
      kind: "job-rollup",
      installationId: Number(id),
      ...(refilling.has(id) && { refillRuns: true }),
    })),
    SPREAD_SECONDS,
  );
  return rows.length;
}
