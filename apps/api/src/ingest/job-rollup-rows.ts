/**
 * What the job rollup's tables share (src/ingest/job-rollup.ts, src/ingest/job-detail.ts): the
 * counters every row sums from job_timing, and the writer that sets a range of rows from a fresh
 * build, touching only rows that changed.
 */
import {
  billsBySecond,
  isProviderId,
  labelOfEnvironment,
  providerOfEnvironment,
} from "@relayrunner/providers";
import { environmentFor } from "../reports/environments.ts";
import { getTableColumns, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { type Db, isMissingColumn, schema } from "../db/index.ts";
import {
  BILLED_MINUTES,
  countIf,
  DURATION_MS,
  FAILED,
  OK,
  RAN_ON_RUNNER,
  RUNNER_FAILED,
  WAITED_MS,
} from "../reports/job-sql.ts";
import { SHORT_JOB_SECONDS } from "../reports/runner-rates.ts";
import { COST_BASIS } from "./job-cost.ts";

// Statements per D1 batch. Each row's statement binds about 30 values, under D1's 100 per statement.
const BATCH = 50;

export const COUNTERS = [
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
export type Counts = Record<(typeof COUNTERS)[number], number>;

const t = schema.jobTiming;
/** A runner started the job (RAN_ON_RUNNER), as a boolean expression. */
export const RAN = sql`(${RAN_ON_RUNNER})`;
const ranFor = (value: unknown) => sql`case when ${RAN} then ${value} else 0 end`;
const isShort = sql`(${DURATION_MS} < ${SHORT_JOB_SECONDS * 1000})`;
/** The job's queue time is known. */
export const QUEUED = sql`${t.queuedAt} is not null`;

/**
 * The select list that sums COUNTERS over a group of job_timing rows, named as COUNTERS are. For
 * either database (src/reports/job-source.ts): Postgres lowercases a name that isn't quoted.
 */
export const COUNTER_COLUMNS: SQL = sql`count(*) as jobs,
  ${countIf(OK)} as succeeded,
  ${countIf(FAILED)} as failed,
  ${countIf(sql`not ${OK} and not ${FAILED}`)} as cancelled,
  ${countIf(RUNNER_FAILED)} as "runnerFailures",
  ${countIf(sql`${RAN} and ${isShort}`)} as "shortJobs",
  sum(${ranFor(DURATION_MS)}) as "runMs",
  sum(${ranFor(BILLED_MINUTES)}) as "roundedMinutes",
  sum(${ranFor(sql`case when ${isShort} then ${BILLED_MINUTES} else 0 end`)})
    as "shortRoundedMinutes",
  sum(case when ${RAN} and ${QUEUED} then ${WAITED_MS} else 0 end) as "waitMs",
  ${countIf(sql`${RAN} and ${QUEUED}`)} as "waitedJobs",
  coalesce(sum(${t.costMicros}), 0) as "costMicros",
  coalesce(sum(${t.includedMicros}), 0) as "includedMicros",
  count(${t.costMicros}) as "costedJobs",
  ${countIf(sql`${t.costBasis} = ${COST_BASIS.estimated}`)} as "estimatedJobs",
  sum(case when ${RAN} and ${t.costMicros} is null then ${BILLED_MINUTES} else 0 end)
    as "unpricedMinutes"`;

/** A group's COUNTERS as numbers. */
export const countsOf = (group: Partial<Record<keyof Counts, unknown>>) =>
  Object.fromEntries(COUNTERS.map((c) => [c, Number(group[c] ?? 0)])) as Counts;

/**
 * SQL separates jobs with and without a cost. Keep that split in the stored key for
 * per-second runners so runMs is exact for each part, even after daily compaction.
 * Readers derive the public environment from the sample labels. Machine keys stay intact.
 */
export function rollupRunner(labels: string[], group: string, machine: string, costedJobs: number) {
  const { key } = environmentFor(labels, group || null, machine || null);
  if (Number(costedJobs) === 0) return key;
  const provider = providerOfEnvironment(key);
  return isProviderId(provider) && billsBySecond(provider, labelOfEnvironment(key))
    ? JSON.stringify([key, "costed"])
    : key;
}

/** job_timing's labels JSON, as a list. */
export function labelsOf(json: string): string[] {
  try {
    const labels: unknown = JSON.parse(json);
    return Array.isArray(labels) ? labels.map(String) : [];
  } catch {
    return [];
  }
}

/** A row of any rollup table: its installation, `at` (the hour or day, epoch ms) and its fields. */
export type Row = { installationId: number; at: number };

/** One rollup table, as the writer sees it. */
export interface Level<R extends Row> {
  // oxlint-disable-next-line typescript/no-explicit-any -- any of the rollup's drizzle tables
  table: any;
  // The hour or day column, and its field name.
  at: SQLiteColumn;
  atField: string;
  // The primary key's fields after installation and `at`.
  keys: readonly (keyof R & string)[];
  // The other fields a build sets: compared to tell a changed row, and written on conflict.
  fields: readonly (keyof R & string)[];
  // A nullable field whose migration can land after the code that reads it: null until then.
  addedField?: keyof R & string;
}

export const keyOf = <R extends Row>(level: Level<R>, row: R) =>
  JSON.stringify([row.installationId, row.at, ...level.keys.map((key) => row[key])]);

// JSON.stringify writes a histogram's integer keys in order, so equal histograms compare equal.
const same = <R extends Row>(level: Level<R>, a: R, b: R) =>
  level.fields.every((field) => JSON.stringify(a[field]) === JSON.stringify(b[field]));

/** The level's rows for the installation in [from, to) that match `where`, or just their `fields`. */
export async function selectRows<R extends Row>(
  db: Db,
  level: Level<R>,
  installationId: number,
  from: number,
  to: number,
  options?: { where?: SQL },
): Promise<R[]>;
export async function selectRows<R extends Row, K extends keyof R & string>(
  db: Db,
  level: Level<R>,
  installationId: number,
  from: number,
  to: number,
  options: { where?: SQL; fields: readonly K[] },
): Promise<Pick<R, K | "at">[]>;
export async function selectRows<R extends Row>(
  db: Db,
  level: Level<R>,
  installationId: number,
  from: number,
  to: number,
  { where = sql`true`, fields }: { where?: SQL; fields?: readonly (keyof R & string)[] } = {},
): Promise<R[]> {
  const { table, at } = level;
  const read = (columns: Record<string, SQLiteColumn>): Promise<Record<string, unknown>[]> =>
    db
      .select(columns)
      .from(table)
      .where(
        sql`${table.installationId} = ${installationId} and ${at} >= ${from} and ${at} < ${to}
          and ${where}`,
      );
  const all: Record<string, SQLiteColumn> = getTableColumns(table);
  const columns: Record<string, SQLiteColumn> = fields
    ? { [level.atField]: at, ...Object.fromEntries(fields.map((field) => [field, all[field]!])) }
    : all;
  const rows = await read(columns).catch(async (error: unknown) => {
    const added = level.addedField;
    if (!added || !(added in columns) || !isMissingColumn(error)) throw error;
    const { [added]: _, ...rest } = columns;
    return (await read(rest)).map((row) => ({ ...row, [added]: null }));
  });
  return rows.map((row) => {
    const { [level.atField]: when, ...rest } = row;
    return { ...rest, at: (when as Date).getTime() } as R;
  });
}

/**
 * Writes `rows` over the level's rows for the installation in [from, to): rows that changed or are
 * new are upserted, rows no longer there are deleted, and the rest aren't touched. `extra` is
 * written into every new or changed row. Returns the statements written.
 */
export async function replaceRows<R extends Row>(
  db: Db,
  level: Level<R>,
  installationId: number,
  from: number,
  to: number,
  rows: R[],
  extra: Record<string, unknown> = {},
) {
  const { table, at } = level;
  const existing = new Map(
    (await selectRows(db, level, installationId, from, to)).map((row) => [keyOf(level, row), row]),
  );
  const fresh = new Set(rows.map((row) => keyOf(level, row)));
  const keyWhere = (row: R) =>
    sql.join(
      [
        sql`${table.installationId} = ${row.installationId}`,
        sql`${at} = ${row.at}`,
        ...level.keys.map((key) => sql`${table[key]} = ${row[key]}`),
      ],
      sql` and `,
    );
  const statements = [
    ...[...existing.values()]
      .filter((row) => !fresh.has(keyOf(level, row)))
      .map((row) => db.delete(table).where(keyWhere(row))),
    ...rows
      .filter((row) => {
        const before = existing.get(keyOf(level, row));
        return !before || !same(level, before, row);
      })
      .map(({ at: when, ...row }) =>
        db
          .insert(table)
          .values({ ...row, ...extra, [level.atField]: new Date(when) })
          .onConflictDoUpdate({
            target: [table.installationId, at, ...level.keys.map((key) => table[key])],
            set: Object.fromEntries(
              level.fields.map((field) => [field, sql.raw(`excluded.${table[field].name}`)]),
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
