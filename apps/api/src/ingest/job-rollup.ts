/**
 * The shared job rollup (job_rollup_hour, job_rollup_day and job_rollup_state in src/db/schema.ts):
 * every finished job that wasn't skipped and isn't a pick, summed per installation, UTC hour, runner
 * environment (environmentFor), route step and whether a runner ran it, with histograms of run and wait times
 * (src/ingest/job-histogram.ts).
 *
 * Each installation's rows are built by its `job-rollup` installation task, queued hourly by
 * enqueueJobRollups, and queued again a minute later by a run that is still backfilling
 * (jobRollupTask).
 * A run does at most this much, so it stays small however long an installation waited:
 *
 * 1. Builds forward from built_through. Behind today, that is one whole UTC day (a new installation
 *    starts at the oldest day job_timing holds whole, so this is the backfill). Otherwise it is the
 *    hours since built_through, plus the ROLLUP_REBUILD_HOURS before it again for jobs that finish
 *    a little late.
 * 2. Builds one dirty day again (src/ingest/job-rollup-dirty.ts): a day whose jobs changed after it
 *    was built.
 * 3. Moves the oldest day of hours older than JOB_ROLLUP_HOURLY_DAYS into job_rollup_day.
 *
 * job_rollup_day outlives the installation (src/db/schema.ts): jobRollupFlush writes everything the
 * rollup would hold into it, for the batch that deletes the installation.
 *
 * A build reads the range's jobs from job_timing and writes only rows that changed, deleting rows
 * no job is left in. It never builds a day job_timing no longer holds, since it would find no jobs
 * there and delete good rows.
 */
import { sql } from "drizzle-orm";
import { type Db, createDb, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { enqueueInstallationTasks } from "../github/installation-queue.ts";
import {
  BILLED_MINUTES,
  DURATION_MS,
  FAILED,
  OK,
  PICK,
  RAN_ON_RUNNER,
  RUNNER_FAILED,
  WAIT_MS,
} from "../reports/job-sql.ts";
import { environmentFor } from "../reports/environments.ts";
import { jobRoutingPick } from "../reports/routed-jobs.ts";
import { SHORT_JOB_SECONDS } from "../reports/runner-rates.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { COST_BASIS } from "./job-cost.ts";
import { addHistogram, type Histogram, histogramOf } from "./job-histogram.ts";
import { oldestRollupDay, ROLLUP_REBUILD_HOURS } from "./job-rollup-dirty.ts";

const hourly = schema.jobRollupHour;
const daily = schema.jobRollupDay;
const state = schema.jobRollupState;

/** The UTC hour the hourly cron marks the last days dirty, as a safety net. */
export const JOB_ROLLUP_DIRTY_HOUR = 2;
/** Days of hours kept before a day moves to job_rollup_day. */
export const JOB_ROLLUP_HOURLY_DAYS = 90;
// Queued tasks are spread over this many seconds, as signals' are.
const SPREAD_SECONDS = 20 * 60;
// While an installation backfills, the next day waits this long, so the backfill of every
// installation at once (after a deploy) reads job_timing over about an hour instead of in a burst
// that holds up webhook writes. D1 runs one query at a time.
const CATCH_UP_DELAY_SECONDS = 60;
// Statements per D1 batch. Each row's statement binds about 30 values, under D1's 100 per statement.
const BATCH = 50;

const KEYS = ["runner", "provider", "usageType", "public", "step", "ran"] as const;
const COUNTERS = [
  "jobs",
  "succeeded",
  "failed",
  "cancelled",
  "runnerFailures",
  "shortJobs",
  "runMs",
  "roundedMinutes",
  "shortRoundedMinutes",
  "waitMs",
  "waitedJobs",
  "costMicros",
  "includedMicros",
  "costedJobs",
  "estimatedJobs",
  "unpricedMinutes",
] as const;
const HISTOGRAMS = ["okRunHist", "otherRunHist", "waitHist"] as const;
// A row's representative runner, outside the key (src/db/schema.ts).
const SAMPLE = ["labels", "runnerGroupName"] as const;

type Key = Pick<typeof hourly.$inferSelect, (typeof KEYS)[number] | (typeof SAMPLE)[number]>;
type Counts = Record<(typeof COUNTERS)[number], number>;
type Histograms = Record<(typeof HISTOGRAMS)[number], Histogram>;
/** A row of either level: the key, `at` (the hour or the day, epoch ms) and its measures. */
type RollupRow = Key & { installationId: number; at: number } & Counts & Histograms;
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

// The same sample, measures and histograms. JSON.stringify writes a histogram's integer keys in
// order.
const sameMeasures = (a: RollupRow, b: RollupRow) =>
  sampleOf(a) === sampleOf(b) &&
  COUNTERS.every((c) => a[c] === b[c]) &&
  HISTOGRAMS.every((h) => JSON.stringify(a[h]) === JSON.stringify(b[h]));

// Hour rows summed per UTC day.
const toDays = (rows: RollupRow[]) => sumRows(rows, (row) => utcDay(row.at));

// group_concat's list of ms values, as numbers.
const times = (list: string | null) => (list ? list.split(",").map(Number) : []);

/**
 * One installation's jobs that finished in [from, to), summed per hour and rollup key. SQL sums
 * them per hour and job_timing's runner columns, and lists each group's times, which are counted
 * into histograms here. Reads job_timing_installation_idx and each job's pick by key.
 */
async function jobRollupRows(
  db: Db,
  installationId: number,
  from: number,
  to: number,
): Promise<RollupRow[]> {
  const t = schema.jobTiming;
  const repo = schema.githubRepository;
  const ran = sql`(${RAN_ON_RUNNER})`;
  const ranFor = (value: unknown) => sql`case when ${ran} then ${value} else 0 end`;
  const isShort = sql`(${DURATION_MS} < ${SHORT_JOB_SECONDS * 1000})`;
  const queued = sql`${t.queuedAt} is not null`;
  const groups = await db.all<
    Omit<Key, "runner"> &
      Counts & {
        machineId: string;
        hour: number;
        okRuns: string | null;
        otherRuns: string | null;
        waits: string | null;
      }
  >(sql`
    select ${t.completedAt} - ${t.completedAt} % ${sql.raw(String(HOUR_MS))} as hour,
      ${t.labels} as labels,
      coalesce(${t.runnerGroupName}, '') as runnerGroupName,
      coalesce(${t.machineId}, '') as machineId,
      coalesce(${t.provider}, '') as provider,
      coalesce(${t.usageType}, 0) as usageType,
      coalesce(${repo.private} = 0, 0) as public,
      case when rd.id is null then '' else coalesce(rd.step, 'unknown') end as step,
      ${ran} as ran,
      count(*) as jobs,
      sum(${OK}) as succeeded,
      sum(${FAILED}) as failed,
      sum(not ${OK} and not ${FAILED}) as cancelled,
      coalesce(sum(${RUNNER_FAILED}), 0) as runnerFailures,
      sum(${ranFor(isShort)}) as shortJobs,
      sum(${ranFor(DURATION_MS)}) as runMs,
      sum(${ranFor(BILLED_MINUTES)}) as roundedMinutes,
      sum(${ranFor(sql`case when ${isShort} then ${BILLED_MINUTES} else 0 end`)})
        as shortRoundedMinutes,
      sum(case when ${ran} and ${queued} then max(0, ${WAIT_MS}) else 0 end) as waitMs,
      sum(${ran} and ${queued}) as waitedJobs,
      coalesce(sum(${t.costMicros}), 0) as costMicros,
      coalesce(sum(${t.includedMicros}), 0) as includedMicros,
      count(${t.costMicros}) as costedJobs,
      sum(coalesce(${t.costBasis} = ${COST_BASIS.estimated}, 0)) as estimatedJobs,
      sum(case when ${ran} and ${t.costMicros} is null then ${BILLED_MINUTES} else 0 end)
        as unpricedMinutes,
      group_concat(case when ${ran} and ${OK} then ${DURATION_MS} end) as okRuns,
      group_concat(case when ${ran} and not ${OK} then ${DURATION_MS} end) as otherRuns,
      group_concat(case when ${ran} and ${queued} then max(0, ${WAIT_MS}) end) as waits
    from ${t}
      left join ${repo} on ${repo.id} = ${t.repositoryId}
      left join route_decision as rd on rd.id = ${jobRoutingPick}
    where ${t.installationId} = ${installationId}
      and ${t.completedAt} >= ${from} and ${t.completedAt} < ${to}
      and coalesce(${t.conclusion}, '') <> 'skipped' and not ${PICK}
    group by 1, 2, 3, 4, 5, 6, 7, 8, 9`);
  // Groups whose labels differ can share a runner (each machine-routed job has its own labels):
  // summed into one row per runner here.
  return sumRows(
    groups.map((group) => ({
      installationId,
      at: Number(group.hour),
      runner: environmentFor(
        labelsOf(group.labels),
        group.runnerGroupName || null,
        group.machineId || null,
      ).key,
      labels: group.labels,
      runnerGroupName: group.runnerGroupName,
      provider: group.provider,
      usageType: Number(group.usageType),
      public: Number(group.public),
      step: group.step,
      ran: Number(group.ran),
      ...(Object.fromEntries(COUNTERS.map((c) => [c, Number(group[c] ?? 0)])) as Counts),
      okRunHist: histogramOf(times(group.okRuns)),
      otherRunHist: histogramOf(times(group.otherRuns)),
      waitHist: histogramOf(times(group.waits)),
    })),
  );
}

// job_timing's labels JSON, as a list.
function labelsOf(json: string): string[] {
  try {
    const labels: unknown = JSON.parse(json);
    return Array.isArray(labels) ? labels.map(String) : [];
  } catch {
    return [];
  }
}

type Level = typeof hourly | typeof daily;
const atColumn = (table: Level) => (table === hourly ? hourly.hour : daily.day);

async function selectRows(db: Db, table: Level, installationId: number, from: number, to: number) {
  const at = atColumn(table);
  const rows = await db
    .select()
    .from(table)
    .where(sql`${table.installationId} = ${installationId} and ${at} >= ${from} and ${at} < ${to}`);
  return rows.map((row): RollupRow => {
    const { hour, day, ...rest } = row as typeof row & { hour?: Date; day?: Date };
    return { ...rest, at: (hour ?? day)!.getTime() };
  });
}

/**
 * Writes `rows` over the level's rows for the installation in [from, to): rows that changed or are
 * new are upserted, rows no longer there are deleted, and the rest aren't touched. Returns the
 * statements written.
 */
async function replaceRows(
  db: Db,
  table: Level,
  installationId: number,
  from: number,
  to: number,
  rows: RollupRow[],
  // job_rollup_day's github_account_id.
  githubAccountId?: number,
) {
  const at = atColumn(table);
  const account = table === daily ? { githubAccountId } : {};
  const existing = new Map(
    (await selectRows(db, table, installationId, from, to)).map((row) => [keyOf(row), row]),
  );
  const fresh = new Set(rows.map(keyOf));
  const keyWhere = (row: RollupRow) =>
    sql.join(
      [
        sql`${table.installationId} = ${row.installationId}`,
        sql`${at} = ${row.at}`,
        ...KEYS.map((key) => sql`${table[key]} = ${row[key]}`),
      ],
      sql` and `,
    );
  const statements = [
    ...[...existing.values()]
      .filter((row) => !fresh.has(keyOf(row)))
      .map((row) => db.delete(table).where(keyWhere(row))),
    ...rows
      .filter((row) => {
        const before = existing.get(keyOf(row));
        return !before || !sameMeasures(before, row);
      })
      .map(({ at: when, ...row }) =>
        db
          .insert(table)
          .values({
            ...row,
            ...account,
            [table === hourly ? "hour" : "day"]: new Date(when),
          } as never)
          .onConflictDoUpdate({
            target: [table.installationId, at, ...KEYS.map((key) => table[key])],
            set: Object.fromEntries(
              [...SAMPLE, ...COUNTERS, ...HISTOGRAMS].map((c) => [
                c,
                sql.raw(`excluded.${table[c].name}`),
              ]),
            ),
          }),
      ),
  ];
  for (let start = 0; start < statements.length; start += BATCH) {
    const [first, ...rest] = statements.slice(start, start + BATCH);
    if (first) await db.batch([first, ...rest]);
  }
  return statements.length;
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
  return replaceRows(db, hourly, installationId, from, to, rows);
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
  const hours = await selectRows(db, hourly, installationId, day, day + DAY_MS);
  const account = await accountOf(db, installationId);
  if (account === null) return null;
  await replaceRows(db, daily, installationId, day, day + DAY_MS, toDays(hours), account);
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
  select ${DAY_COLUMNS.map((_, i) => `json_extract(value, '$[${i}]')`).join(", ")} from json_each(?1) where true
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
 * the batch that deletes the installation (src/operator/admin-delete.ts), so its spend history
 * outlives it like cost_day's. Days job_timing still holds and the rollup hasn't built, or has
 * marked dirty, are read from job_timing; the other days from job_rollup_hour. Each day's rows are
 * set, never added to, so the flush can run again.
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
  const hours = await selectRows(db, hourly, installationId, 0, Number.MAX_SAFE_INTEGER);
  rows.push(...hours.filter((row) => !fromRaw.has(utcDay(row.at))));
  const days = toDays(rows).map((row) =>
    DAY_FIELDS.map((field) =>
      field === "githubAccountId" ? account : field === "day" ? row.at : row[field],
    ),
  );
  const statements: D1PreparedStatement[] = [];
  for (let start = 0; start < days.length; start += FLUSH_ROWS)
    statements.push(
      db.$client.prepare(FLUSH_SQL).bind(JSON.stringify(days.slice(start, start + FLUSH_ROWS))),
    );
  return statements;
}

/**
 * One run of an installation's rollup: builds forward from built_through (a day at a time while
 * behind today), builds one dirty day again, and compacts one old day. Returns whether days
 * before today are still to build. Dirty days wait for the hourly runs.
 */
export async function runJobRollup(
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<boolean> {
  const floor = oldestRollupDay(now);
  await db
    .insert(state)
    .values({ installationId, builtThrough: new Date(floor) })
    .onConflictDoNothing();
  const [current] = await db
    .select({ builtThrough: sql<number>`${state.builtThrough}`, dirtyDays: state.dirtyDays })
    .from(state)
    .where(sql`${state.installationId} = ${installationId}`);
  if (!current) return false;
  const today = utcDay(now);
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
  // An installation idle past job_timing's retention starts again from what it still holds.
  let built = Math.max(Number(current.builtThrough), floor);
  if (built < today) {
    await rebuildJobRollup(db, installationId, built, built + DAY_MS, now);
    built += DAY_MS;
  } else {
    await rebuildJobRollup(
      db,
      installationId,
      Math.max(floor, built - ROLLUP_REBUILD_HOURS * HOUR_MS),
      hour,
      now,
    );
    built = hour;
  }
  // max(): a task retried alongside another never moves it back.
  await db
    .update(state)
    .set({
      builtThrough: sql`max(${state.builtThrough}, ${built})`,
      updatedAt: new Date(now),
    })
    .where(sql`${state.installationId} = ${installationId}`);

  // The newest dirty day first. Its mark goes before the jobs are read, so a write while it's built
  // marks it again; days job_timing no longer holds whole are dropped.
  const dirty = current.dirtyDays
    .filter((day) => day >= floor && day < built)
    .sort((a, b) => b - a);
  const [day] = dirty;
  const stale = current.dirtyDays.filter((d) => d < floor);
  if (day !== undefined || stale.length) {
    await db
      .update(state)
      .set({
        dirtyDays: sql`(select json_group_array(value) from json_each(${state.dirtyDays})
          where value >= ${floor} and value <> ${day ?? -1})`,
      })
      .where(sql`${state.installationId} = ${installationId}`);
  }
  if (day !== undefined) {
    try {
      await rebuildJobRollup(db, installationId, day, Math.min(day + DAY_MS, built), now);
    } catch (error) {
      await db
        .update(state)
        .set({
          dirtyDays: sql`(select json_group_array(value) from (
            select value from json_each(${state.dirtyDays}) union select ${day}))`,
        })
        .where(sql`${state.installationId} = ${installationId}`);
      throw error;
    }
  }

  await compactJobRollup(db, installationId, now);
  return built < today;
}

/**
 * The `job-rollup` installation task. A run that is still backfilling queues the next one
 * CATCH_UP_DELAY_SECONDS later instead of waiting for the hourly cron, so a new installation's
 * 61-day backfill takes about an hour, a day per run.
 */
export async function jobRollupTask(env: Env, installationId: number) {
  if (await runJobRollup(createDb(env.DB), installationId))
    await env.INSTALLATION_TASKS.send(
      { kind: "job-rollup", installationId },
      { delaySeconds: CATCH_UP_DELAY_SECONDS },
    );
}

/**
 * Queues a `job-rollup` task for each installation a workspace uses that has work: no rollup yet,
 * dirty days, a built_through behind today, or a job finished since the hours it last built.
 */
export async function enqueueJobRollups(env: Env, now = Date.now()) {
  const db = createDb(env.DB);
  const installation = schema.githubInstallation;
  const t = schema.jobTiming;
  const rows = await db
    .all<{ id: number }>(
      sql`
    select ${installation.id} as id from ${installation}
      left join ${state} on ${state.installationId} = ${installation.id}
    where ${installation.suspendedAt} is null
      and exists (select 1 from ${schema.workspace}
        where ${schema.workspace.installationId} = ${installation.id})
      and (${state.installationId} is null or ${state.dirtyDays} <> '[]'
        or ${state.builtThrough} < ${utcDay(now)}
        or exists (select 1 from ${t} where ${t.installationId} = ${installation.id}
          and ${t.completedAt} >= ${state.builtThrough} - ${ROLLUP_REBUILD_HOURS * HOUR_MS}))`,
    )
    // A deploy ahead of its migration: nothing to build until the tables exist.
    .catch((error: unknown) => {
      if (isMissingTable(error)) return [];
      throw error;
    });
  await enqueueInstallationTasks(
    env,
    rows.map(({ id }) => ({ kind: "job-rollup", installationId: Number(id) })),
    SPREAD_SECONDS,
  );
  return rows.length;
}
