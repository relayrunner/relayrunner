// What copying the app's tables from D1 to Postgres knows about each one (docs/postgres.md).
import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import * as schema from "../db/schema.ts";
import type { Env } from "../env.ts";

/** Whether this Worker copies: never once the app itself writes to Postgres. */
export const copiesToPostgres = (env: Env) =>
  env.COPY_TO_POSTGRES === "on" && env.APP_DATABASE !== "postgres" && Boolean(env.APP_DB);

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

export interface CopiedTable {
  name: string;
  columns: string[];
  key: string[];
  tracked: boolean;
  /** The most rows to read at once. */
  mostRows: number;
}

export const TABLES: CopiedTable[] = Object.values(schema)
  .filter((value) => is(value, SQLiteTable))
  .map((table) => {
    const { name, columns, primaryKeys } = getTableConfig(table);
    const key = primaryKeys[0]?.columns ?? columns.filter((column) => column.primary);
    return {
      name,
      columns: columns.map((column) => column.name),
      key: key.map((column) => column.name),
      tracked: TRACKED.has(name),
      // Its rows hold up to 700,000 characters each, and D1 answers with at most 50 MB.
      mostRows: name === "job_report_day" ? 50 : 2_000,
    };
  });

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
