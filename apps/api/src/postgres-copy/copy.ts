/**
 * Copies the app's D1 tables to Postgres and keeps the copy current until the switch
 * (docs/postgres.md). Every table is read a page at a time in key order, and Postgres's rows between
 * the page's first and last key are made the same, so one pass both copies and compares a table.
 * Changes to big tables come from the list their triggers write in D1.
 *
 * Progress is saved in Postgres (`d1_copy`), in the same transaction as the rows it's about, so a
 * run can stop anywhere and the next one carries on.
 */
import { Client } from "pg";
import { isRetryable } from "../db/errors.ts";
import type { Env } from "../env.ts";
import { isRefusedRow, rootCause } from "../history/index.ts";
import { log } from "../log.ts";
import {
  CHANGES,
  type CopiedTable,
  copiesToPostgres,
  CREATE_CHANGES,
  TABLES,
  triggersOf,
} from "./tables.ts";

type Key = (string | number)[];
type Row = Record<string, unknown>;
type Pace = {
  /** How long one run goes on. The cron starts one a minute. */
  runMs: number;
  /** Waits this many times as long as each D1 read took, so the copy leaves D1 to everyone else. */
  restFactor: number;
  /** The time in SQL a page aims for: a slower one makes the next page smaller. */
  pageMs: number;
  /** A read that ran, or waited its turn, this long means D1 is busy, and copying stops. */
  slowMs: number;
  /** How long it then leaves D1 alone. */
  pauseMs: number;
  /** How often a small table is read again. */
  rereadMs: number;
  /** How long to wait for new changes once everything is copied. */
  idleMs: number;
};

const PACE: Pace = {
  runMs: 50_000,
  restFactor: 4,
  pageMs: 30,
  slowMs: 1_000,
  pauseMs: 5 * 60_000,
  rereadMs: 5 * 60_000,
  idleMs: 5_000,
};

const CHANGES_AT_ONCE = 500;
const FIRST_PAGE = 20;
const MAX_PAGE = 2_000;
/** A page aims to stay under this many characters, since some rows hold a day's report. */
const PAGE_CHARS = 2_000_000;
/** From here a table that's read whole should have triggers instead. */
const BIG_TABLE = 20_000;
/** With more rows than this left over, copying stops until someone has looked. */
const MAX_LEFTOVERS = 1_000;
/** A run that stopped without saying so holds the lease this long. */
const LEASE_MS = 2 * 60_000;

const STATE = `
  create schema if not exists d1_copy;
  create table if not exists d1_copy.state (
    id int primary key check (id = 1), holder text, held_until bigint not null default 0,
    paused_until bigint not null default 0, change_position bigint not null default 0
  );
  insert into d1_copy.state (id) values (1) on conflict do nothing;
  -- position is the last key copied in this pass, and done_at when a pass last ended.
  create table if not exists d1_copy.progress (
    table_name text primary key, position text, passes int not null default 0,
    rows bigint not null default 0, differed bigint not null default 0,
    last_rows bigint, last_differed bigint, done_at bigint
  );
  -- Rows Postgres didn't take, tried again in every run.
  create table if not exists d1_copy.leftover (
    table_name text, row_key text, error text not null, primary key (table_name, row_key)
  );`;

/** D1 is busy, so copying stops for a while. */
class Busy extends Error {}
/** Another run holds the lease. */
class Superseded extends Error {}

/** Copies for up to a minute. Answers what's left, or null when another run is at it. */
export async function copyToPostgres(env: Env, pace: Partial<Pace> = {}) {
  if (!copiesToPostgres(env)) throw new Error("Copying to Postgres is off here");
  const client = new Client({
    connectionString: env.APP_DB!.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 30_000,
  });
  // Unheard, a dropped connection would be an uncaught error. The next query fails anyway.
  client.on("error", () => {});
  try {
    await client.connect();
    return await new Copy(env.DB, client, { ...PACE, ...pace }).run();
  } finally {
    await client.end().catch(() => {});
  }
}

class Copy {
  readonly holder = crypto.randomUUID();
  readonly stopAt: number;
  /** Rows per page, by table. */
  readonly pageSizes = new Map<string, number>();
  readonly total = { changes: 0, pages: 0, saved: 0, deleted: 0 };

  constructor(
    readonly d1: D1Database,
    readonly client: Client,
    readonly pace: Pace,
  ) {
    this.stopAt = Date.now() + pace.runMs;
  }

  async run() {
    await checkTarget(this.client);
    if (!(await this.takeLease())) return null;
    try {
      await this.watchChanges();
      await this.retryLeftovers();
      while (Date.now() < this.stopAt) {
        const changes = await this.copyChanges();
        // Changes first: a long list means they arrive faster than one page's worth.
        if (changes === CHANGES_AT_ONCE) continue;
        const next = await this.nextTable();
        if (next) await this.copyPage(next.table, next.position);
        else if (!changes) {
          if (Date.now() + this.pace.idleMs >= this.stopAt) break;
          await sleep(this.pace.idleMs);
        }
      }
      return await this.finish();
    } catch (error) {
      if (error instanceof Superseded) return null;
      if (!(error instanceof Busy)) throw error;
      await this.client.query("update d1_copy.state set paused_until = $1", [
        Date.now() + this.pace.pauseMs,
      ]);
      log.warn("postgres_copy.paused", "D1 is busy, so copying to Postgres waits", {
        reason: error.message,
        ...this.total,
      });
      return null;
    } finally {
      await this.client
        .query("update d1_copy.state set holder = null, held_until = 0 where holder = $1", [
          this.holder,
        ])
        .catch(() => {});
    }
  }

  private async takeLease() {
    const now = Date.now();
    const { rowCount } = await this.client.query(
      `update d1_copy.state set holder = $1, held_until = $2
        where held_until < $3 and paused_until < $3`,
      [this.holder, now + LEASE_MS, now],
    );
    return rowCount === 1;
  }

  /**
   * A transaction that only the run holding the lease can commit. D1 is read inside it, so whichever
   * commits last read D1 last, and an older read never overwrites a newer one.
   */
  private async transaction<T>(work: () => Promise<T>): Promise<T> {
    await this.client.query("begin");
    try {
      const { rowCount } = await this.client.query(
        "update d1_copy.state set held_until = $2 where holder = $1",
        [this.holder, Date.now() + LEASE_MS],
      );
      if (rowCount !== 1) throw new Superseded();
      const result = await work();
      await this.client.query("commit");
      return result;
    } catch (error) {
      await this.client.query("rollback").catch(() => {});
      throw error;
    }
  }

  /** Runs a query on D1 once. One it turns away stops the run instead of trying again. */
  private async ask<T>(query: () => Promise<T>) {
    try {
      return await query();
    } catch (error) {
      throw isRetryable(error) ? new Busy(String(error)) : error;
    }
  }

  /** Reads D1, then rests. Stops the run when D1 is slow. */
  private async read(sql: string, params: unknown[] = []) {
    const started = Date.now();
    const result = await this.ask(() =>
      this.d1
        .prepare(sql)
        .bind(...params)
        .all<Row>(),
    );
    // The wait for D1's queue is in the time it took, but not in the time SQL ran.
    const tookMs = Date.now() - started;
    if (tookMs > this.pace.slowMs) throw new Busy(`a read took ${tookMs} ms`);
    await sleep(tookMs * this.pace.restFactor);
    return { rows: result.results, sqlMs: result.meta.duration };
  }

  /**
   * Makes sure every big table's triggers are there. Migrations that rebuild a table drop them, and
   * changes since are unknown, so its rows are then copied from the start.
   */
  private async watchChanges() {
    const { rows } = await this.read(
      "select name, sql from sqlite_master where name = ? or (type = 'trigger' and name glob 'postgres_copy_*')",
      [CHANGES],
    );
    const existing = new Map(rows.map((row) => [row.name, row.sql]));
    if (!existing.has(CHANGES)) {
      // A new list numbers its rows from 1 again.
      await this.client.query("update d1_copy.state set change_position = 0");
      await this.ask(() => this.d1.prepare(CREATE_CHANGES).run());
    }
    for (const table of TABLES.filter((each) => each.tracked)) {
      const missing = [...triggersOf(table)].filter(
        ([name, sql]) => normal(existing.get(name)) !== normal(sql),
      );
      if (!missing.length) continue;
      // Forgotten first, so a run that stops here copies the table again.
      await this.client.query("delete from d1_copy.progress where table_name = $1", [table.name]);
      await this.ask(() =>
        this.d1.batch(
          missing.flatMap(([name, sql]) => [
            this.d1.prepare(`drop trigger if exists ${name}`),
            this.d1.prepare(sql),
          ]),
        ),
      );
      log.info("postgres_copy.watching", "D1 now lists this table's changes", {
        table: table.name,
      });
    }
  }

  /** Copies the next rows on the list of changes. Answers how many changes it held. */
  private async copyChanges() {
    const changes = await this.transaction(async () => {
      const after = await this.changePosition();
      const { rows } = await this.read(
        `select id, table_name, row_key from ${CHANGES} where id > ? order by id limit ${CHANGES_AT_ONCE}`,
        [after],
      );
      if (!rows.length) return rows;
      for (const [name, each] of Map.groupBy(rows, (row) => row.table_name)) {
        const table = TABLES.find((known) => known.name === name);
        if (table) await this.copyKeys(table, [...new Set(each.map((row) => String(row.row_key)))]);
      }
      await this.client.query("update d1_copy.state set change_position = $1", [rows.at(-1)!.id]);
      return rows;
    });
    if (changes.length) {
      // Only once Postgres has them. If this doesn't happen, a later run deletes them.
      await this.ask(() =>
        this.d1.prepare(`delete from ${CHANGES} where id <= ?`).bind(changes.at(-1)!.id).run(),
      );
      this.total.changes += changes.length;
    }
    return changes.length;
  }

  private async changePosition() {
    const { rows } = await this.client.query("select change_position from d1_copy.state");
    return Number(rows[0].change_position);
  }

  /** Makes the rows with these keys (JSON lists) the same as in D1. */
  private async copyKeys(table: CopiedTable, keys: string[]) {
    // The cross join keeps SQLite looking each key up instead of reading the table.
    const { rows } = await this.read(
      `select ${names(table.columns, "t.")} from json_each(?) as wanted cross join "${table.name}" as t
        where ${table.key.map((column, i) => `t."${column}" = wanted.value ->> ${i}`).join(" and ")}`,
      [`[${keys.join()}]`],
    );
    await this.save(table, rows, keyScope(table, keys));
  }

  /** Tries again the rows Postgres didn't take before. */
  private async retryLeftovers() {
    const { rows: all } = await this.client.query(
      "select count(*)::int as rows, min(error) as error from d1_copy.leftover",
    );
    // That's no odd row: the tables themselves must differ. Going on row by row would take days.
    if (all[0].rows > MAX_LEFTOVERS)
      throw new Error(`Postgres refused ${all[0].rows} rows, such as: ${all[0].error}`);
    await this.transaction(async () => {
      const { rows } = await this.client.query<{ table_name: string; row_key: string }>(
        `delete from d1_copy.leftover where (table_name, row_key) in (
          select table_name, row_key from d1_copy.leftover limit ${CHANGES_AT_ONCE})
          returning table_name, row_key`,
      );
      for (const [name, each] of Map.groupBy(rows, (row) => row.table_name)) {
        const table = TABLES.find((known) => known.name === name);
        if (table)
          await this.copyKeys(
            table,
            each.map((row) => row.row_key),
          );
      }
    });
  }

  /** The table to read next: ones never read before small ones that were read a while ago. */
  private async nextTable() {
    const { rows } = await this.client.query<{
      table_name: string;
      position: string | null;
      done_at: string | null;
    }>("select table_name, position, done_at from d1_copy.progress");
    const progress = new Map(rows.map((row) => [row.table_name, row]));
    const rereadBefore = Date.now() - this.pace.rereadMs;
    const due = TABLES.map((table) => {
      const { position = null, done_at = null } = progress.get(table.name) ?? {};
      return { table, position, doneAt: done_at === null ? 0 : Number(done_at) };
    }).filter(
      ({ table, position, doneAt }) =>
        position !== null || !doneAt || (!table.tracked && doneAt < rereadBefore),
    );
    // One that's under way is finished before another starts.
    return due.sort(
      (a, b) => Number(b.position !== null) - Number(a.position !== null) || a.doneAt - b.doneAt,
    )[0];
  }

  private async copyPage(table: CopiedTable, position: string | null) {
    const size = this.pageSizes.get(table.name) ?? FIRST_PAGE;
    const after = position === null ? [] : (JSON.parse(position) as Key);
    const key = names(table.key);
    const marks = (from: number) => table.key.map((_, i) => `$${from + i}`).join(", ");
    await this.transaction(async () => {
      const { rows, sqlMs } = await this.read(
        `select ${names(table.columns)} from "${table.name}"
          ${after.length ? `where (${key}) > (${after.map(() => "?").join(", ")})` : ""}
          order by ${key} limit ${size}`,
        after,
      );
      const last = rows.length === size ? keyOf(table, rows.at(-1)!) : undefined;
      // Up to the last key read, or to the end of the table.
      const range = [
        ...(after.length ? [`(${names(table.key, "t.")}) > (${marks(2)})`] : []),
        ...(last ? [`(${names(table.key, "t.")}) <= (${marks(2 + after.length)})`] : []),
      ];
      const { changed, chars } = await this.save(table, rows, {
        sql: range.join(" and ") || "true",
        params: [...after, ...(last ?? [])],
      });
      this.pageSizes.set(table.name, nextSize(size, sqlMs, chars, this.pace.pageMs));
      await this.savePass(table, last, rows.length, await this.unlisted(table, changed));
    });
    this.total.pages += 1;
  }

  /** How many of these rows aren't on the list of changes still to copy. */
  private async unlisted(table: CopiedTable, changed: Set<string>) {
    if (!table.tracked || !changed.size) return changed.size;
    const { rows } = await this.read(
      `select row_key from ${CHANGES} where id > ? and table_name = ?`,
      [await this.changePosition(), table.name],
    );
    const listed = new Set(rows.map((row) => JSON.stringify(JSON.parse(String(row.row_key)))));
    return [...changed].filter((key) => !listed.has(key)).length;
  }

  /** Saves how far a table's pass got, or that it reached the end. */
  private async savePass(
    table: CopiedTable,
    last: Key | undefined,
    count: number,
    differed: number,
  ) {
    const { rows } = await this.client.query(
      `insert into d1_copy.progress as p (table_name, position, rows, differed) values ($1, $2, $3, $4)
        on conflict (table_name) do update set position = excluded.position,
          rows = p.rows + excluded.rows, differed = p.differed + excluded.differed
        returning rows, differed, passes`,
      [table.name, last ? JSON.stringify(last) : null, count, differed],
    );
    if (last) return;
    await this.client.query(
      `update d1_copy.progress set passes = passes + 1, last_rows = rows, last_differed = differed,
        rows = 0, differed = 0, done_at = $2 where table_name = $1`,
      [table.name, Date.now()],
    );
    const pass = { table: table.name, rows: rows[0].rows, differed: rows[0].differed };
    // A big table's changes are listed, so after its first pass nothing else should differ.
    if (table.tracked && rows[0].passes > 0 && pass.differed)
      log.error("postgres_copy.missed", "changes to a table had not been copied", pass);
    if (!table.tracked && pass.rows > BIG_TABLE)
      log.warn("postgres_copy.big_table", "a table read whole has grown: add it to TRACKED", pass);
  }

  /**
   * Makes Postgres's rows in `scope` the same as `rows`, writing only the ones that differ, and
   * answers their keys. A row Postgres doesn't take is left over: its unique value may still be on
   * another row whose own change comes later, or it holds something Postgres can't.
   */
  private async save(
    table: CopiedTable,
    rows: Row[],
    scope: Scope,
  ): Promise<{ changed: Set<string>; chars: number }> {
    const json = JSON.stringify(rows);
    const name = `"${table.name}"`;
    const wanted = `json_populate_recordset(null::${name}, $1)`;
    const key = names(table.key);
    const same = (a: string, b: string) =>
      table.key.map((column) => `${a}."${column}" = ${b}."${column}"`).join(" and ");
    await this.client.query("savepoint page");
    try {
      const removed = await this.client.query<Row>(
        `delete from ${name} as t where ${scope.sql} and not exists (
            select 1 from ${wanted} as w where ${same("w", "t")} and w is not distinct from t)
          returning ${names(table.key, "t.")}`,
        [json, ...scope.params],
      );
      const { rows: added } = await this.client.query<Row>(
        `with wanted as materialized (select * from ${wanted}),
          added as (insert into ${name} (${names(table.columns)})
            select ${names(table.columns)} from wanted on conflict do nothing returning ${key})
          select ${key}, true as added from added
          union all
          select ${key}, false from wanted as w
            where not exists (select 1 from added as a where ${same("a", "w")})
              and not exists (select 1 from ${name} as t where ${same("t", "w")})`,
        [json],
      );
      const [saved, refused] = [true, false].map((each) =>
        added.filter((row) => row.added === each).map((row) => stringKey(table, row)),
      ) as [string[], string[]];
      for (const row of refused)
        await this.leaveOver(table, row, "another row has one of its unique values");
      const changed = new Set([...removed.rows.map((row) => stringKey(table, row)), ...saved]);
      this.total.saved += saved.length;
      this.total.deleted += changed.size - saved.length;
      return { changed, chars: json.length };
    } catch (error) {
      if (!isRefusedRow(error)) throw error;
      await this.client.query("rollback to savepoint page");
      return this.saveInHalves(table, rows, scope, error);
    }
  }

  /** Finds the rows Postgres refuses, so only they are left over. */
  private async saveInHalves(table: CopiedTable, rows: Row[], scope: Scope, error: unknown) {
    const keys = rows.map((row) => stringKey(table, row));
    if (rows.length === 1) {
      await this.leaveOver(table, keys[0]!, String(rootCause(error)));
      return this.save(table, [], scope);
    }
    const inHalf = keyScope(table, keys, scope.params.length + 2);
    // The rows D1 no longer has, which are in neither half.
    const { rowCount } = await this.client.query(
      `delete from "${table.name}" as t where $1::text is not null and ${scope.sql} and not ${inHalf.sql}`,
      ["", ...scope.params, ...inHalf.params],
    );
    this.total.deleted += rowCount ?? 0;
    const middle = Math.ceil(rows.length / 2);
    const result = { changed: new Set<string>(), chars: 0 };
    for (const [from, to] of [
      [0, middle],
      [middle, rows.length],
    ]) {
      const half = await this.save(
        table,
        rows.slice(from, to),
        keyScope(table, keys.slice(from, to)),
      );
      for (const key of half.changed) result.changed.add(key);
      result.chars += half.chars;
    }
    return result;
  }

  private async leaveOver(table: CopiedTable, key: string, error: string) {
    await this.client.query(
      `insert into d1_copy.leftover values ($1, $2, $3)
        on conflict (table_name, row_key) do update set error = excluded.error`,
      [table.name, key, error],
    );
  }

  /** What's left to copy. Once nothing is, new ids carry on from D1's. */
  private async finish() {
    const { rows: progress } = await this.client.query(
      "select table_name, passes, last_rows, last_differed from d1_copy.progress",
    );
    const { rows: leftovers } = await this.client.query(
      "select table_name, count(*)::int as rows, min(error) as error from d1_copy.leftover group by 1",
    );
    const copied = new Map(progress.map((row) => [row.table_name, row]));
    const status = {
      tablesLeft: TABLES.filter(({ name }) => !copied.get(name)?.passes).map(({ name }) => name),
      leftovers,
      // Big tables whose last pass found changes that weren't listed.
      missed: TABLES.filter(({ name, tracked }) => {
        const pass = copied.get(name);
        return tracked && pass?.passes > 1 && pass.last_differed;
      }).map(({ name }) => name),
      rows: progress.reduce((sum, row) => sum + (row.last_rows ?? 0), 0),
      ...this.total,
    };
    if (!status.tablesLeft.length) await this.moveSequences();
    log.info("postgres_copy.ran", "copied D1's changes to Postgres", status);
    return status;
  }

  private async moveSequences() {
    const { rows } = await this.client.query<{ table: string; column: string }>(
      `select table_name as table, column_name as column from information_schema.columns
        where table_schema = current_schema() and is_identity = 'YES'`,
    );
    for (const { table, column } of rows)
      await this.client.query(
        `select setval(pg_get_serial_sequence($1, $2), max("${column}")) from "${table}" having max("${column}") > 0`,
        [`"${table}"`, column],
      );
  }
}

type Scope = {
  /** A condition on `t`, whose values start at $2. */
  sql: string;
  params: unknown[];
};

const keyScope = (table: CopiedTable, keys: string[], at = 2): Scope => ({
  sql: `(${names(table.key, "t.")}) in (select ${names(table.key)} from json_populate_recordset(null::"${table.name}", $${at}))`,
  params: [
    JSON.stringify(
      keys.map((key) => {
        const values = JSON.parse(key) as Key;
        return Object.fromEntries(table.key.map((column, i) => [column, values[i]]));
      }),
    ),
  ],
});

const names = (columns: string[], of = "") =>
  columns.map((column) => `${of}"${column}"`).join(", ");

/** A row's key as D1 has it, where a boolean is a 1 or a 0. */
const keyOf = (table: CopiedTable, row: Row) =>
  table.key.map((column) => {
    const value = row[column];
    return typeof value === "boolean" ? Number(value) : value;
  }) as Key;
const stringKey = (table: CopiedTable, row: Row) => JSON.stringify(keyOf(table, row));

/** Up to twice as many rows as this page, or as few as its time and size ask for. */
const nextSize = (size: number, sqlMs: number, chars: number, pageMs: number) =>
  Math.floor(
    Math.min(
      MAX_PAGE,
      Math.max(10, size * Math.min(2, pageMs / (sqlMs || 1), PAGE_CHARS / (chars || 1))),
    ),
  );

/** Refuses a database where the copy would come out wrong. */
async function checkTarget(client: Client) {
  const { rows } = await client.query(
    `select 'B' < 'a' and 'z' < 'é' as by_byte,
      exists (select 1 from pg_constraint where contype = 'f' and connamespace = current_schema()::regnamespace) as linked`,
  );
  if (!rows[0].by_byte)
    throw new Error("Create the Postgres database with locale 'C', so keys sort as in D1");
  if (rows[0].linked)
    throw new Error("Add foreign keys after copying: until then a row can come before its parent");
  await client.query(STATE);
}

const normal = (sql: unknown) =>
  String(sql ?? "")
    .toLowerCase()
    .replace(/[\s;]+/g, " ")
    .trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
