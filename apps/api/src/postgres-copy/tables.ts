// What copying the app's tables from D1 to Postgres knows about each one (docs/postgres.md).
import { getTableName, is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import * as schema from "../db/schema.ts";

/**
 * Big tables, where D1 triggers note each change in CHANGES. The rest are small enough to read whole
 * every few minutes, which costs D1 less than an extra write for every change. `copy.ts` warns when
 * one of those has grown.
 */
export const TRACKED = new Set([
  "activity_event",
  "actions_usage",
  "actions_usage_day",
  "ai_cache",
  "cost_day",
  "job_detail_day",
  "job_report_day",
  "job_rollup_day",
  "job_rollup_hour",
  "job_timing",
  "job_timing_daily",
  "job_type",
  "native_check_job",
  "provider_job_usage",
  "pull_request",
  "pull_request_paths",
  "route_decision",
  "route_decision_hour",
  "route_decision_relay",
  "runner_request",
  "runner_wait_day",
  "signal_day",
  "workflow_job",
  "workflow_run",
]);

/** D1's list of changed rows: which table, and the row's primary key as a JSON list. */
export const CHANGES = "postgres_copy_change";

/** D1 never gives out an id twice (`autoincrement`), so a position in the list stays one. */
export const CREATE_CHANGES = `create table if not exists ${CHANGES} (id integer primary key autoincrement, table_name text not null, row_key text not null)`;

/**
 * A trigger that has D1 refuse every write to the app's tables, once triggers list the changes to
 * all of them. The message is one that `isRetryable` knows. Each has a name of its own, so a copier
 * that read the names earlier can't drop a newer one.
 */
export const stopD1 = (id: string) =>
  `create trigger "${STOP}${id}" before insert on ${CHANGES} begin select raise(abort, 'transient issue: the app is moving to Postgres'); end`;
export const STOP = "postgres_copy_stop_";

export interface CopiedTable {
  name: string;
  columns: string[];
  key: string[];
  /** The key's columns that hold whole numbers, by position. SQLite also keeps a 0.5 there. */
  wholeKeys: number[];
  /**
   * What D1 reads a page from, always by the key: while D1's statistics say a table is small, it can
   * otherwise read and sort all of it for each page.
   */
  pages: string;
  tracked: boolean;
  /** Whether other tables' rows point at its rows, and may go with them. */
  parent: boolean;
  /** The most rows to read at once. */
  mostRows: number;
}

const configs = Object.values(schema)
  .filter((value) => is(value, SQLiteTable))
  .map((table) => getTableConfig(table));
const parents = new Set(
  configs.flatMap(({ foreignKeys }) =>
    foreignKeys.map((key) => getTableName(key.reference().foreignTable)),
  ),
);

/** The foreign keys that delete a row together with the one it points at. */
const cascades = configs.flatMap(({ name, foreignKeys }) =>
  foreignKeys
    .filter(({ onDelete }) => onDelete === "cascade")
    .map((key) => {
      const { columns, foreignColumns, foreignTable } = key.reference();
      return {
        table: name,
        columns: columns.map((column) => column.name),
        parent: getTableName(foreignTable),
        parentColumns: foreignColumns.map((column) => column.name),
      };
    }),
);

export const TABLES: CopiedTable[] = configs.map(({ name, columns, primaryKeys }) => {
  const key = primaryKeys[0]?.columns ?? columns.filter((column) => column.primary);
  const isOwnId = key.length === 1 && key[0]!.getSQLType() === "integer";
  return {
    name,
    columns: columns.map((column) => column.name),
    key: key.map((column) => column.name),
    wholeKeys: key.flatMap((column, i) => (column.getSQLType() === "integer" ? [i] : [])),
    pages: `"${name}" ${isOwnId ? "not indexed" : `indexed by "sqlite_autoindex_${name}_1"`}`,
    tracked: TRACKED.has(name),
    parent: parents.has(name),
    // Its rows hold up to 700,000 characters each, and D1 answers with at most 50 MB.
    mostRows: name === "job_report_day" ? 50 : 2_000,
  };
});

/**
 * Statements that each delete a page of the rows D1 would delete along with these rows of a table,
 * the furthest first. They take the rows' keys as a JSON list and how many rows to delete.
 */
export function deletesUnder({ name, key }: CopiedTable): string[] {
  const list = (columns: string[], of: string) =>
    columns.map((column) => `${of}."${column}"`).join(", ");
  const under = (parent: string, rows: string, path: string[]): string[] =>
    cascades
      .filter((cascade) => cascade.parent === parent && !path.includes(cascade.table))
      .flatMap(({ table, columns, parentColumns }) => {
        const those = `(${list(columns, "t")}) in (select ${list(parentColumns, "t")} from "${parent}" as t where ${rows})`;
        return [
          ...under(table, those, [...path, table]),
          `delete from "${table}" where rowid in (select t.rowid from "${table}" as t where ${those} limit ?2) returning 1`,
        ];
      });
  const keys = key.map((_, i) => `value ->> ${i}`).join();
  return under(name, `(${list(key, "t")}) in (select ${keys} from json_each(?1))`, [name]);
}

/** A table's triggers, by name. A key that changes is noted before and after. */
export function triggersOf({ name, key }: CopiedTable): Map<string, string> {
  const note = (row: "old" | "new") =>
    `insert into ${CHANGES} (table_name, row_key) values ('${name}', json_array(${key.map((column) => `${row}."${column}"`).join(", ")}));`;
  const moved = key.map((column) => `old."${column}" is not new."${column}"`).join(" or ");
  const trigger = (event: string, on: string, body: string, when = "") =>
    [
      `postgres_copy_${name}_${event}`,
      `create trigger postgres_copy_${name}_${event} after ${on} on "${name}"${when} begin ${body} end`,
    ] as const;
  return new Map([
    trigger("insert", "insert", note("new")),
    trigger("update", "update", note("new")),
    trigger("move", "update", note("old"), ` when ${moved}`),
    trigger("delete", "delete", note("old")),
  ]);
}

/**
 * Postgres's list of changed rows, once the app is on Postgres. It has a schema of its own, which the
 * triggers go with when it's dropped.
 */
export const WATCH_POSTGRES = `
  create schema if not exists d1_changes;
  create table if not exists d1_changes.list (
    id bigint generated always as identity primary key, table_name text not null, row_key text not null
  );`;
/**
 * Has Postgres refuse every write to the app's tables, since each one adds to the list. Making the
 * trigger waits for the writes that already did, so after it the list has all of them. The message
 * is one that `isRetryable` knows.
 */
export const STOP_POSTGRES = `
  create or replace function d1_changes.stop() returns trigger language plpgsql as $$ begin
    raise exception 'transient issue: the app is moving to D1';
  end $$;
  create or replace trigger stop before insert on d1_changes.list
    for each row execute function d1_changes.stop();`;
/** Only when it's there, because looking for a trigger to drop holds up the app's writes too. */
export const LET_POSTGRES_GO = `do $$ begin
  if exists (select 1 from pg_trigger where tgname = 'stop' and tgrelid = to_regclass('d1_changes.list'))
    then drop trigger stop on d1_changes.list; end if; end $$`;
export const UNWATCH_POSTGRES = "drop schema if exists d1_changes cascade";
export const PENDING_IN_POSTGRES = "select count(*)::int as pending from d1_changes.list";

/**
 * Makes a table's triggers in Postgres. They run once for each statement, not each row, and nothing
 * reads the list in a serializable transaction, so it never makes two of the app's writes conflict.
 */
export function watchInPostgres({ name, key }: CopiedTable) {
  const keys = `json_build_array(${key.map((column) => `"${column}"`).join(", ")})::text`;
  const list = (event: string, rows: string) =>
    `create or replace function d1_changes."${name}_${event}"() returns trigger language plpgsql as $$ begin
      insert into d1_changes.list (table_name, row_key) select '${name}', row_key from (${rows}) as changed;
      return null;
    end $$;`;
  const trigger = (on: string, tables: string, event: string) =>
    `create or replace trigger d1_changes_${on} after ${on} on "${name}" referencing ${tables}
      for each statement execute function d1_changes."${name}_${event}"();`;
  return [
    list("one", `select ${keys} as row_key from changed`),
    // A key that changes is listed as it was and as it is.
    list("both", `select ${keys} as row_key from changed union select ${keys} from before`),
    trigger("insert", "new table as changed", "one"),
    trigger("delete", "old table as changed", "one"),
    trigger("update", "new table as changed old table as before", "both"),
  ].join("\n");
}
