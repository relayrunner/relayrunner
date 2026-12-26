/**
 * Copies the app's D1 tables to Postgres and keeps the copy current until the switch
 * (docs/postgres.md). Every table is read a page at a time in key order, and Postgres's rows between
 * the page's first and last key are made the same, so one pass both copies and compares a table.
 * Changes to big tables come from the list their triggers write in D1.
 *
 * Progress is saved in Postgres (`d1_copy`), in the same transaction as the rows it's about, so a
 * run can stop anywhere and the next one carries on.
 */
import type { Client } from "pg";
import { copiesToPostgres } from "../db/connect.ts";
import { isRefusedRow, isRetryable, rootCause } from "../db/errors.ts";
import { withPgClient } from "../db/pg-client.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { CHANGES, type CopiedTable, CREATE_CHANGES, TABLES, triggersOf } from "./tables.ts";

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
  /** How often to look for new changes, unless the last look found a full page of them. */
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
/** A page aims to stay under this many characters, since some rows hold a day's report. */
const PAGE_CHARS = 2_000_000;
/** From here a table that's read whole should have triggers instead. */
const BIG_TABLE = 20_000;
/** With more rows than this left over, copying stops until someone has looked. */
const MAX_LEFTOVERS = 1_000;
/** Under the 15 seconds the database lets a transaction sit idle, so a pause can still be saved. */
const READ_TIMEOUT_MS = 8_000;
const NOT_UNIQUE = "another row has one of its unique values";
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
    last_rows bigint, last_differed bigint, done_at bigint, page_size int
  );
  -- Rows Postgres didn't take, tried again in every run.
  create table if not exists d1_copy.leftover (
    table_name text, row_key text, error text not null, tried_at bigint not null,
    primary key (table_name, row_key)
  );`;

/** D1 is busy, so copying stops for a while. */
class Busy extends Error {}
/** Another run holds the lease. */
class Superseded extends Error {}

/** Copies for up to a minute. Answers what's left, or null when another run is at it. */
export async function copyToPostgres(env: Env, pace: Partial<Pace> = {}) {
  if (!copiesToPostgres(env)) throw new Error("Copying to Postgres is off here");
  // Nothing to say about a dropped connection: the next query fails, and that ends the run.
  return withPgClient(
    env.APP_DB!,
    () => {},
    (client) => new Copy(env.DB, client, { ...PACE, ...pace }).run(),
  );
}

class Copy {
  readonly holder = crypto.randomUUID();
  readonly stopAt: number;
  /** D1 is left alone until then. */
  restUntil = 0;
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
      let lookAt = 0;
      while (Date.now() < this.stopAt) {
        if (Date.now() >= lookAt) {
          // Changes first: a long list means they arrive faster than one page's worth.
          if ((await this.copyChanges()) === CHANGES_AT_ONCE) continue;
          lookAt = Date.now() + this.pace.idleMs;
        }
        const next = await this.nextTable();
        if (next) await this.copyPage(next);
        else if (lookAt >= this.stopAt) break;
        else await sleep(lookAt - Date.now());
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

  /**
   * Runs a query on D1 once, after the rest from the last read. One it turns away stops the run
   * instead of trying again.
   */
  private async ask<T>(query: () => Promise<T>) {
    if (Date.now() < this.restUntil) await sleep(this.restUntil - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Busy("no answer")), READ_TIMEOUT_MS);
    });
    try {
      return await Promise.race([query(), tooLong]);
    } catch (error) {
      throw isRetryable(error) ? new Busy(String(error)) : error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Reads D1, and has the next query wait. Stops the run when D1 is slow. */
  private async read(sql: string, params: unknown[] = []) {
    let started = 0;
    const result = await this.ask(() => {
      started = Date.now();
      return this.d1
        .prepare(sql)
        .bind(...params)
        .all<Row>();
    });
    // The wait for D1's queue is in the time it took, but not in the time SQL ran.
    const tookMs = Date.now() - started;
    if (tookMs > this.pace.slowMs) throw new Busy(`a read took ${tookMs} ms`);
    this.restUntil = Date.now() + tookMs * this.pace.restFactor;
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
    // A new list numbers its rows from 1 again, and one from a restored backup from where it was.
    // What changed meanwhile is unknown, so everything is copied from the start.
    if (
      !existing.has(CHANGES) ||
      ((await this.sequences()).get(CHANGES) ?? 0) < (await this.changePosition())
    )
      await this.client.query(
        "with again as (delete from d1_copy.progress) update d1_copy.state set change_position = 0",
      );
    if (!existing.has(CHANGES)) await this.ask(() => this.d1.prepare(CREATE_CHANGES).run());
    const tracked = TABLES.filter((each) => each.tracked);
    const wanted = new Set(tracked.flatMap((table) => [...triggersOf(table).keys()]));
    // A table that's no longer tracked shouldn't keep paying for its triggers.
    const unwanted = [...existing.keys()].filter(
      (name) => name !== CHANGES && !wanted.has(String(name)),
    );
    if (unwanted.length)
      await this.ask(() =>
        this.d1.batch(unwanted.map((name) => this.d1.prepare(`drop trigger if exists ${name}`))),
      );
    for (const table of tracked) {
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
      await this.copyListed(rows);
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

  /** The last id D1 gave out in each table that never gives one out twice. */
  private async sequences() {
    const { rows } = await this.read("select name, seq from sqlite_sequence");
    return new Map(rows.map((row) => [String(row.name), Number(row.seq)]));
  }

  private async changePosition() {
    const { rows } = await this.client.query("select change_position from d1_copy.state");
    return rows[0].change_position as number;
  }

  /** Makes the rows with these keys (JSON lists) the same as in D1. */
  private async copyKeys(table: CopiedTable, keys: string[]) {
    for (let from = 0; from < keys.length;) {
      const size = this.pageSize(table);
      const some = keys.slice(from, from + size);
      // The cross join keeps SQLite looking each key up instead of reading the table.
      const { rows, sqlMs } = await this.read(
        `select ${names(table.columns, "t.")} from json_each(?) as wanted cross join "${table.name}" as t
          where ${table.key.map((column, i) => `t."${column}" = wanted.value ->> ${i}`).join(" and ")}`,
        [`[${some.join()}]`],
      );
      const { chars } = await this.save(table, rows, keyScope(table, some));
      this.resize(table, size, rows.length, sqlMs, chars);
      from += size;
    }
  }

  private pageSize = (table: CopiedTable) => this.pageSizes.get(table.name) ?? FIRST_PAGE;

  /** The next page has up to twice as many rows, or as few as this one's time and size ask for. */
  private resize(table: CopiedTable, size: number, read: number, sqlMs: number, chars: number) {
    // A page that wasn't full says nothing about how a bigger one would do.
    const most = read === size ? 2 : 1;
    const factor = Math.min(most, this.pace.pageMs / (sqlMs || 1), PAGE_CHARS / (chars || 1));
    const next = Math.floor(Math.min(table.mostRows, Math.max(10, size * factor)));
    this.pageSizes.set(table.name, next);
  }

  /** Tries again the rows Postgres didn't take before. */
  private async retryLeftovers() {
    await this.transaction(async () => {
      const { rows } = await this.client.query<{ table_name: string; row_key: string }>(
        `delete from d1_copy.leftover where (table_name, row_key) in (
            select table_name, row_key from d1_copy.leftover order by tried_at limit ${CHANGES_AT_ONCE})
          returning table_name, row_key`,
      );
      await this.copyListed(rows);
    });
    const { rows } = await this.client.query(
      "select count(*)::int as rows, min(error) as error from d1_copy.leftover where error <> $1",
      [NOT_UNIQUE],
    );
    // That's no odd row: the tables themselves must differ. Going on row by row would take days.
    if (rows[0].rows > MAX_LEFTOVERS)
      throw new Error(`Postgres refused ${rows[0].rows} rows, such as: ${rows[0].error}`);
  }

  private async copyListed(rows: Row[]) {
    for (const [name, each] of Map.groupBy(rows, (row) => row.table_name)) {
      const table = TABLES.find((known) => known.name === name);
      if (table) await this.copyKeys(table, [...new Set(each.map((row) => String(row.row_key)))]);
    }
  }

  /** The table to read next: ones never read before small ones that were read a while ago. */
  private async nextTable() {
    const { rows } = await this.client.query<{
      table_name: string;
      position: string | null;
      passes: number;
      done_at: number | null;
      page_size: number;
    }>("select table_name, position, passes, done_at, page_size from d1_copy.progress");
    const progress = new Map(rows.map((row) => [row.table_name, row]));
    const rereadBefore = Date.now() - this.pace.rereadMs;
    const due = TABLES.map((table) => {
      const row = progress.get(table.name);
      // Page sizes carry over from the run before.
      if (row && !this.pageSizes.has(table.name)) this.pageSizes.set(table.name, row.page_size);
      const { position = null, passes = 0, done_at = null } = row ?? {};
      return { table, position, passes, doneAt: done_at ?? 0 };
    }).filter(
      ({ table, position, doneAt }) =>
        position !== null || !doneAt || (!table.tracked && doneAt < rereadBefore),
    );
    // One that's under way is finished before another starts.
    return due.sort(
      (a, b) => Number(b.position !== null) - Number(a.position !== null) || a.doneAt - b.doneAt,
    )[0];
  }

  private async copyPage({ table, position, passes }: Next) {
    const size = this.pageSize(table);
    const after = position === null ? [] : (JSON.parse(position) as Key);
    const key = names(table.key);
    const marks = (from: number) => table.key.map((_, i) => `$${from + i}`).join(", ");
    await this.transaction(async () => {
      const { rows: read, sqlMs } = await this.read(
        `select ${names(table.columns)} from "${table.name}"
          ${after.length ? `where (${key}) > (${after.map(() => "?").join(", ")})` : ""}
          order by ${key} limit ${size}`,
        after,
      );
      const more = read.length === size;
      // A key Postgres can't hold can't mark where the page ends, so its row waits for the next one.
      const end = more ? read.findLastIndex((row) => isHoldable(stringKey(table, row))) : size;
      const rows = read.slice(0, end + 1);
      if (more && !rows.length) throw new Error(`Postgres can't hold any of a page's keys`);
      const last = more ? keyOf(table, rows.at(-1)!) : undefined;
      // Up to the last key read, or to the end of the table.
      const range = [
        ...(after.length ? [`(${names(table.key, "t.")}) > (${marks(2)})`] : []),
        ...(last ? [`(${names(table.key, "t.")}) <= (${marks(2 + after.length)})`] : []),
      ];
      const { changed, chars } = await this.save(table, rows, {
        sql: range.join(" and ") || "true",
        params: [...after, ...(last ?? [])],
      });
      this.resize(table, size, read.length, sqlMs, chars);
      // In a first pass every row is new, so there's no need to ask D1 which ones it listed.
      const differed = passes ? await this.unlisted(table, changed) : changed.size;
      await this.savePass(table, last, rows.length, differed);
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
      `insert into d1_copy.progress as p (table_name, position, rows, differed, page_size)
        values ($1, $2, $3, $4, $5)
        on conflict (table_name) do update set position = excluded.position,
          rows = p.rows + excluded.rows, differed = p.differed + excluded.differed,
          page_size = excluded.page_size
        returning rows, differed, passes`,
      [table.name, last ? JSON.stringify(last) : null, count, differed, this.pageSize(table)],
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
      const { rows: results } = await this.client.query<Row>(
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
      const keysWhere = (added: boolean) =>
        results.filter((row) => row.added === added).map((row) => stringKey(table, row));
      const saved = keysWhere(true);
      await this.leaveOver(table, keysWhere(false), NOT_UNIQUE);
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
      await this.leaveOver(table, keys, String(rootCause(error)));
      return this.save(table, [], scope);
    }
    const inHalf = keyScope(table, keys, scope.params.length + 2);
    // The rows D1 no longer has, which are in neither half.
    const result = await this.save(table, [], {
      sql: `${scope.sql} and not ${inHalf.sql}`,
      params: [...scope.params, ...inHalf.params],
    });
    const middle = Math.ceil(rows.length / 2);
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

  private async leaveOver(table: CopiedTable, keys: string[], error: string) {
    if (!keys.length) return;
    await this.client.query(
      `insert into d1_copy.leftover select $1, key, $3, $4 from unnest($2::text[]) as key
        on conflict (table_name, row_key) do update
          set error = excluded.error, tried_at = excluded.tried_at`,
      [table.name, keys, error, Date.now()],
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
    const given = await this.sequences();
    const { rows } = await this.client.query<{ table: string; column: string }>(
      `select table_name as table, column_name as column from information_schema.columns
        where table_schema = current_schema() and is_identity = 'YES'`,
    );
    for (const { table, column } of rows)
      await this.client.query(
        `select setval(pg_get_serial_sequence($1, $2),
          greatest((select max("${column}") from "${table}"), $3, 0) + 1, false)`,
        [`"${table}"`, column, given.get(table) ?? 0],
      );
  }
}

/** A table to read next, and how far its pass got. */
type Next = { table: CopiedTable; position: string | null; passes: number };

type Scope = {
  /** A condition on `t`, whose values start at $2. */
  sql: string;
  params: unknown[];
};

const keyScope = (table: CopiedTable, keys: string[], at = 2): Scope => ({
  sql: `(${names(table.key, "t.")}) in (select ${names(table.key)} from json_populate_recordset(null::"${table.name}", $${at}))`,
  params: [
    JSON.stringify(
      // Postgres has no row with a key it can't hold.
      keys.filter(isHoldable).map((key) => {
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

/** Whether Postgres can hold this JSON as text: no NUL, and no half of a surrogate pair. */
const isHoldable = (json: string) => !/\\u(0000|d[89a-f])/i.test(json);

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
