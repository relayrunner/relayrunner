/**
 * What copying between D1 and Postgres shares in both directions (docs/postgres.md). Progress is
 * saved in Postgres (`d1_copy`), so a run can stop anywhere and the next one carries on.
 */
import type { Client } from "pg";
import { isRetryable } from "../db/errors.ts";
import { log } from "../log.ts";
import { type CopiedTable, TABLES } from "./tables.ts";

export type Side = "postgres" | "d1";
export type Key = (string | number)[];
export type Row = Record<string, unknown>;
export type Pace = {
  /** How long one run goes on. The cron starts one a minute. */
  runMs: number;
  /** Waits this many times as long as each D1 read took, so the copy leaves D1 to everyone else. */
  restFactor: number;
  /** The time in SQL a page aims for: a slower one makes the next page smaller. */
  pageMs: number;
  /** Two reads in a row that ran, or waited their turn, this long mean D1 is busy, and copying stops. */
  slowMs: number;
  /** How long it then leaves D1 alone. */
  pauseMs: number;
  /** How often a table whose changes aren't listed is read again. */
  rereadMs: number;
  /** How often to look for new changes, unless the last look found a full page of them. */
  idleMs: number;
};

export const PACE: Pace = {
  runMs: 50_000,
  restFactor: 4,
  pageMs: 30,
  slowMs: 1_000,
  pauseMs: 5 * 60_000,
  rereadMs: 5 * 60_000,
  idleMs: 5_000,
};

export const CHANGES_AT_ONCE = 500;
const FIRST_PAGE = 20;
/** A page aims to stay under this many characters, since some rows hold a day's report. */
export const PAGE_CHARS = 2_000_000;
/** From here a table that's read whole should have triggers instead. */
const BIG_TABLE = 20_000;
/** With more rows than this left over, copying stops until someone has looked. */
const MAX_LEFTOVERS = 1_000;
/** After this many pauses in a row in which nothing was copied, someone should look. */
const MOST_PAUSES = 6;
/** Under the 15 seconds the database lets a transaction sit idle, so a pause can still be saved. */
const READ_TIMEOUT_MS = 8_000;
export const NOT_UNIQUE = "another row has one of its unique values";
/** A run that stopped without saying so holds the lease this long. */
const LEASE_MS = 2 * 60_000;

/** Nothing else can use D1's time while the app waits for the copy to finish. */
export const FINISH_PACE: Pace = { ...PACE, restFactor: 0, slowMs: Infinity };
/** Short, because the app waits for it when a request stopped halfway. */
export const FINISH_LEASE_MS = 20_000;
/** How long to wait for another request that's finishing the copy. */
const FINISH_WAIT_MS = 25_000;
export const finishHolder = () => `finish ${crypto.randomUUID()}`;
/** Workers on the database the app left can go on this long, and it refuses their writes until then. */
export const OLD_WORKERS_MS = 15 * 60_000;

export const STATE = `
  create schema if not exists d1_copy;
  create table if not exists d1_copy.state (
    id int primary key check (id = 1), holder text, held_until bigint not null default 0,
    paused_until bigint not null default 0, change_position bigint not null default 0,
    copying_to text, refused_to text, closing boolean not null default false,
    d1_runs bigint not null default 0
  );
  insert into d1_copy.state (id) values (1) on conflict do nothing;
  -- position is the last key copied in this pass, and done_at when a pass last ended.
  create table if not exists d1_copy.progress (
    table_name text primary key, position text, passes int not null default 0,
    rows bigint not null default 0, differed bigint not null default 0,
    last_rows bigint, last_differed bigint, done_at bigint, page_size int, columns text
  );
  -- Rows the other database didn't take, tried again in every run.
  create table if not exists d1_copy.leftover (
    table_name text, row_key text, error text not null, tried_at bigint not null,
    primary key (table_name, row_key)
  );
  -- The pauses since rows were last copied.
  create table if not exists d1_copy.pause (paused_at bigint not null);`;

/** Starts copying to the other database from the beginning. */
const TURN = `with again as (delete from d1_copy.progress)
  update d1_copy.state set
    change_position = 0, copying_to = $1, refused_to = null, closing = false, d1_runs = 0`;

/** Tables whose columns aren't the ones they were copied with. */
const OLD_COLUMNS = `json_to_recordset($1) as now (name text, columns text)
  where p.table_name = now.name and p.columns is distinct from now.columns`;

/** Whether a database holds anybody's rows. The migrations add a few of their own to other tables. */
export const IS_USED =
  'select exists (select 1 from "user") or exists (select 1 from github_installation) as used';

const REFUSED =
  "The app moved to the other database and back before the copy turned around. What it wrote there isn't copied: see docs/postgres.md";

/** D1 is busy, so copying stops for a while. */
export class Busy extends Error {}
/** Another run holds the lease. */
export class Superseded extends Error {}

/**
 * One run of the copier, whichever way it copies: `ToPostgres` or `ToD1` says how a row gets across.
 * Every table is read a page at a time in key order, and the other database's rows between the page's
 * first and last key are made the same, so one pass both copies and compares a table. In between, the
 * rows that triggers have listed as changed are copied.
 */
export abstract class Run {
  abstract readonly to: Side;
  /** Refuses a database where the copy would come out wrong. */
  protected abstract check(): Promise<void>;
  /** Throws if copying went the other way and wasn't finished, because it would now delete those rows. */
  protected abstract checkFinished(before: Side | null): Promise<void>;
  /** Makes sure the triggers that list changes are there, and the other direction's aren't. */
  protected abstract watchChanges(): Promise<void>;
  /** Copies the next rows on the list of changes. Answers how many changes it held. */
  protected abstract copyChanges(): Promise<number>;
  protected abstract retryLeftovers(): Promise<void>;
  protected abstract copyPage(next: Next): Promise<void>;
  /** Has new ids carry on from the ones already given out. */
  protected abstract moveSequences(): Promise<void>;
  /** Whether triggers list this table's changes. */
  protected abstract isListed(table: CopiedTable): boolean;

  readonly holder: string = crypto.randomUUID();
  protected readonly leaseMs: number = LEASE_MS;
  readonly stopAt: number;
  /** D1 is left alone until then. */
  restUntil = 0;
  /** One slow answer can be the network, even from an idle D1. */
  private lastWasSlow = false;
  /** Rows per page, by table. */
  readonly pageSizes = new Map<string, number>();
  readonly total = { changes: 0, pages: 0, saved: 0, deleted: 0 };

  constructor(
    readonly d1: D1Database,
    readonly client: Client,
    readonly pace: Pace,
    /** Shortly before the switch every table's changes are listed, so none can be missed. */
    readonly closing = false,
  ) {
    this.stopAt = Date.now() + pace.runMs;
  }

  async run() {
    const { rows } = await this.client.query("select 'B' < 'a' and 'z' < 'é' as by_byte");
    if (!rows[0].by_byte)
      throw new Error("Create the Postgres database with locale 'C', so keys sort as in D1");
    await this.client.query(STATE);
    if (!(await this.takeLease())) return null;
    try {
      await this.noteMove();
      await this.check();
      await this.turnAround();
      await this.watchChanges();
      await this.noteColumns();
      await this.retryLeftovers();
      await this.countLeftovers();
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
      await this.notePause(error.message);
      return null;
    } finally {
      await this.release();
    }
  }

  /** The same rows can fail in every run, and then the copy falls behind for good. */
  private async notePause(reason: string) {
    if (this.total.changes || this.total.pages) await this.forgetPauses();
    await this.client.query("insert into d1_copy.pause values ($1)", [Date.now()]);
    const { rows } = await this.client.query<{ pauses: number; since: number }>(
      "select count(*)::int as pauses, min(paused_at) as since from d1_copy.pause",
    );
    const { pauses, since } = rows[0]!;
    const fields = { to: this.to, reason, pauses, ...this.total };
    log.warn("postgres_copy.paused", "D1 was slow or didn't answer, so copying waits", fields);
    // Once every so many pauses, so it's said again while it goes on.
    if (pauses % MOST_PAUSES === 0)
      log.error("postgres_copy.stuck", "the copy between D1 and Postgres isn't getting on", {
        ...fields,
        since: new Date(Number(since)).toISOString(),
      });
  }

  private forgetPauses = () => this.client.query("delete from d1_copy.pause");

  protected async release() {
    await this.client
      .query("update d1_copy.state set holder = null, held_until = 0 where holder = $1", [
        this.holder,
      ])
      .catch(() => {});
  }

  /**
   * Notes that the app is on another database than when copying last ran, until copying turns around.
   * If the app then moves back first, nothing says what it wrote in between, so a person has to look.
   */
  private async noteMove() {
    await this.client.query(
      `update d1_copy.state set refused_to = $1
        where refused_to is null and copying_to is not null and copying_to <> $1`,
      [this.to],
    );
    const { rowCount } = await this.client.query(
      "select 1 from d1_copy.state where refused_to <> $1",
      [this.to],
    );
    if (rowCount) throw new Error(REFUSED);
  }

  /** When the app has changed databases, copying changes direction: what was the copy is now right. */
  private async turnAround() {
    const { rows } = await this.client.query<{ copying_to: Side | null }>(
      "select copying_to from d1_copy.state",
    );
    const before = rows[0]!.copying_to;
    if (before === this.to) return;
    await this.checkFinished(before);
    await this.client.query(TURN, [this.to]);
    log.info("postgres_copy.turned", "the copy between D1 and Postgres starts", { to: this.to });
  }

  /**
   * Has a table copied again when its columns changed. A migration runs before the Worker that knows
   * its new column is deployed, so rows it filled may have been copied without that column.
   */
  private async noteColumns() {
    await this.client.query(
      `update d1_copy.progress as p set
          position = null, done_at = null, passes = 0, rows = 0, differed = 0, columns = now.columns
        from ${OLD_COLUMNS}`,
      [columnsNow()],
    );
  }

  /** How many tables have other columns than when they were copied. */
  protected async countOldColumns() {
    const { rows } = await this.client.query(
      `select count(*)::int as tables from d1_copy.progress as p, ${OLD_COLUMNS}`,
      [columnsNow()],
    );
    return rows[0].tables as number;
  }

  private async takeLease() {
    const now = Date.now();
    const { rowCount } = await this.client.query(
      `update d1_copy.state set holder = $1, held_until = $2
        where held_until < $3 and paused_until < $3`,
      [this.holder, now + this.leaseMs, now],
    );
    return rowCount === 1;
  }

  /**
   * Has one request finish the copy when the app changes databases, while the others wait for it.
   * Answers whether the app can go on.
   */
  protected async oneFinishes(steps: {
    /** Why the copy can't be finished within seconds, if it can't. */
    unready: () => Promise<string | undefined>;
    /** Stops the old database's writes, copies the last rows and turns the copy around. */
    finish: () => Promise<void>;
    /** Has the old database take writes again after a failure. */
    letGo: (reason: unknown) => Promise<void>;
  }) {
    const until = Date.now() + FINISH_WAIT_MS;
    for (;;) {
      const { rows } = await this.client.query(
        `select copying_to, refused_to <> $1 as refused,
            holder like 'finish %' and held_until >= $2 as finishing from d1_copy.state`,
        [this.to, Date.now()],
      );
      const { copying_to, refused, finishing } = rows[0];
      if (copying_to !== this.to) return true;
      if (refused) return this.refuse(REFUSED);
      // The databases are left to the request that's finishing, which copies the last changes.
      if (!finishing) {
        // Asked before taking the lease, so the copier can go on until it's ready.
        const problem = await steps.unready();
        if (problem) return this.refuse(problem);
        if (await this.takeOver()) {
          await this.finishNow(steps);
          return true;
        }
      }
      if (Date.now() > until) return false;
      await sleep(250);
    }
  }

  protected refuse(reason: string) {
    log.warn("postgres_copy.unready", "the app can't go on in the other database yet", {
      to: this.to,
      reason,
    });
    return false;
  }

  private async finishNow({ finish, letGo }: Parameters<Run["oneFinishes"]>[0]) {
    const started = Date.now();
    try {
      await finish();
    } catch (error) {
      await letGo(error);
      throw error;
    } finally {
      await this.release();
    }
    log.info("postgres_copy.finished", "the app goes on in the other database", {
      to: this.to,
      ...this.total,
      durationMs: Date.now() - started,
    });
  }

  /** Copies the last rows, once the old database takes no more writes. */
  protected async copyRest(unready: () => Promise<string | undefined>) {
    while (await this.copyChanges());
    // Rows that swapped a unique value, or point at each other, can need another try.
    for (let tries = 0; tries < 3; tries += 1) await this.retryLeftovers();
    // Again, now that nothing can change: the old copier may have found something since.
    const problem = await unready();
    if (problem) throw new Error(`The copy can't be finished: ${problem}`);
    await this.moveSequences();
  }

  /** What a copy in either direction still misses, if anything. */
  protected async unfinished() {
    const { tablesLeft, leftovers, missed } = await this.status();
    if (tablesLeft.length || leftovers.length || missed.length)
      return JSON.stringify({ tablesLeft, leftovers, missed });
    if (await this.countOldColumns()) return "a table got a new column";
    return undefined;
  }

  /** Has the copier go the other way from `pausedUntil`, in the transaction that ends this copy. */
  protected async handOver(pausedUntil: number) {
    await this.client.query(TURN, [this.to === "postgres" ? "d1" : "postgres"]);
    await this.client.query(
      "update d1_copy.state set holder = null, held_until = 0, paused_until = $1",
      [pausedUntil],
    );
  }

  /** Takes the lease from the copier, which stops at its next step, but not from another request. */
  protected async takeOver() {
    const now = Date.now();
    const { rowCount } = await this.client.query(
      `update d1_copy.state set holder = $1, held_until = $2
        where copying_to = $4 and (held_until < $3 or holder is null or holder not like 'finish %')`,
      [this.holder, now + this.leaseMs, now, this.to],
    );
    return rowCount === 1;
  }

  /**
   * A transaction that only the run holding the lease can commit. D1 is read inside it, so whichever
   * commits last read D1 last, and an older read never overwrites a newer one.
   */
  protected async transaction<T>(work: () => Promise<T>): Promise<T> {
    await this.client.query("begin");
    try {
      await this.keepLease();
      const result = await work();
      await this.client.query("commit");
      return result;
    } catch (error) {
      await this.client.query("rollback").catch(() => {});
      throw error;
    }
  }

  /** Before each write that can't be in a transaction: only the run holding the lease goes on. */
  protected async keepLease() {
    const { rowCount } = await this.client.query(
      "update d1_copy.state set held_until = $2 where holder = $1",
      [this.holder, Date.now() + this.leaseMs],
    );
    if (rowCount !== 1) throw new Superseded();
  }

  /**
   * Runs a query on D1 once, after the rest from the last read. One it turns away stops the run
   * instead of trying again.
   */
  protected async ask<T>(query: () => Promise<T>) {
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

  /** Asks D1, and has the next query wait. Stops the run when D1 is slow twice in a row. */
  protected async timed<T>(query: () => Promise<T>) {
    let started = 0;
    const result = await this.ask(() => {
      started = Date.now();
      return query();
    });
    // The wait for D1's queue is in the time it took, but not in the time SQL ran.
    const tookMs = Date.now() - started;
    const { slowMs, restFactor } = this.pace;
    const isSlow = tookMs > slowMs;
    if (isSlow && this.lastWasSlow) throw new Busy(`a second query in a row took ${tookMs} ms`);
    this.lastWasSlow = isSlow;
    // Not longer, because Postgres ends a transaction that waits 15 seconds.
    this.restUntil = Date.now() + Math.min(tookMs, slowMs) * restFactor;
    return result;
  }

  protected async read(sql: string, params: unknown[] = []) {
    const { results, meta } = await this.timed(() =>
      this.d1
        .prepare(sql)
        .bind(...params)
        .all<Row>(),
    );
    return { rows: results, sqlMs: meta.duration };
  }

  protected async changePosition() {
    const { rows } = await this.client.query("select change_position from d1_copy.state");
    return rows[0].change_position as number;
  }

  protected pageSize = (table: CopiedTable) => this.pageSizes.get(table.name) ?? FIRST_PAGE;

  /** The next page has up to twice as many rows, or as few as this one's time and size ask for. */
  protected resize(table: CopiedTable, size: number, read: number, sqlMs: number, chars: number) {
    // A page that wasn't full says nothing about how a bigger one would do.
    const most = read === size ? 2 : 1;
    const factor = Math.min(most, this.pace.pageMs / (sqlMs || 1), PAGE_CHARS / (chars || 1));
    const next = Math.floor(Math.min(table.mostRows, Math.max(10, size * factor)));
    this.pageSizes.set(table.name, next);
  }

  private async countLeftovers() {
    const { rows } = await this.client.query(
      "select count(*)::int as rows, min(error) as error from d1_copy.leftover where error <> $1 and error !~ $2",
      [NOT_UNIQUE, "(FOREIGN KEY|UNIQUE) constraint failed"],
    );
    // Rows that wait for another one don't count. The rest is no odd row: the tables themselves must differ. Going on row by row would take days.
    if (rows[0].rows > MAX_LEFTOVERS)
      throw new Error(`${this.to} refused ${rows[0].rows} rows, such as: ${rows[0].error}`);
  }

  /** The table to read next: ones never read, then ones read a while ago whose changes aren't listed. */
  private async nextTable(): Promise<Next | undefined> {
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
        position !== null || !doneAt || (!this.isListed(table) && doneAt < rereadBefore),
    );
    // One that's under way is finished before another starts, and parents come before their rows.
    return due.sort(
      (a, b) =>
        Number(b.position !== null) - Number(a.position !== null) ||
        a.doneAt - b.doneAt ||
        Number(b.table.parent) - Number(a.table.parent),
    )[0];
  }

  /** Saves how far a table's pass got, or that it reached the end. */
  protected async savePass(
    table: CopiedTable,
    last: Key | undefined,
    count: number,
    differed: number,
  ) {
    const { rows } = await this.client.query(
      `insert into d1_copy.progress as p (table_name, position, rows, differed, page_size, columns)
        values ($1, $2, $3, $4, $5, $6)
        on conflict (table_name) do update set position = excluded.position,
          rows = p.rows + excluded.rows, differed = p.differed + excluded.differed,
          page_size = excluded.page_size
        returning rows, differed, passes`,
      [
        table.name,
        last ? JSON.stringify(last) : null,
        count,
        differed,
        this.pageSize(table),
        names(table.columns),
      ],
    );
    if (last) return;
    await this.client.query(
      `update d1_copy.progress set passes = passes + 1, last_rows = rows, last_differed = differed,
        rows = 0, differed = 0, done_at = $2 where table_name = $1`,
      [table.name, Date.now()],
    );
    const pass = {
      to: this.to,
      table: table.name,
      rows: rows[0].rows,
      differed: rows[0].differed,
    };
    // After the first pass, only changes on the list should differ.
    if (this.isListed(table) && rows[0].passes > 0 && pass.differed)
      log.error("postgres_copy.missed", "changes to a table had not been copied", pass);
    if (!this.isListed(table) && pass.rows > BIG_TABLE)
      log.warn("postgres_copy.big_table", "a table read whole has grown: add it to TRACKED", pass);
  }

  protected async leaveOver(table: CopiedTable, keys: string[], error: string) {
    if (!keys.length) return;
    await this.client.query(
      `insert into d1_copy.leftover select $1, key, $3, $4 from unnest($2::text[]) as key
        on conflict (table_name, row_key) do update
          set error = excluded.error, tried_at = excluded.tried_at`,
      [table.name, keys, error, Date.now()],
    );
  }

  protected async status() {
    const { rows: progress } = await this.client.query(
      "select table_name, passes, done_at, last_rows, last_differed from d1_copy.progress",
    );
    const { rows: leftovers } = await this.client.query(
      "select table_name, count(*)::int as rows, min(error) as error from d1_copy.leftover group by 1",
    );
    const copied = new Map(progress.map((row) => [row.table_name, row]));
    return {
      to: this.to,
      tablesLeft: TABLES.filter(({ name }) => !copied.get(name)?.done_at).map(({ name }) => name),
      leftovers,
      // Tables whose last pass found changes that weren't listed.
      missed: TABLES.filter((table) => {
        const pass = copied.get(table.name);
        return this.isListed(table) && pass?.passes > 1 && pass.last_differed;
      }).map(({ name }) => name),
      rows: progress.reduce((sum, row) => sum + (row.last_rows ?? 0), 0),
      ...this.total,
    };
  }

  /** Answers what's left to copy. */
  private async finish() {
    await this.forgetPauses();
    const status = await this.status();
    if (!status.tablesLeft.length) await this.moveSequences();
    log.info("postgres_copy.ran", "copied changes between D1 and Postgres", status);
    return status;
  }
}

/** A table to read next, and how far its pass got. */
export type Next = { table: CopiedTable; position: string | null; passes: number };

const columnsNow = () =>
  JSON.stringify(TABLES.map(({ name, columns }) => ({ name, columns: names(columns) })));

export const names = (columns: string[], of = "") =>
  columns.map((column) => `${of}"${column}"`).join(", ");

/** A row's key as D1 has it, where a boolean is a 1 or a 0. */
export const keyOf = (table: CopiedTable, row: Row) =>
  table.key.map((column) => {
    const value = row[column];
    return typeof value === "boolean" ? Number(value) : value;
  }) as Key;
export const stringKey = (table: CopiedTable, row: Row) => JSON.stringify(keyOf(table, row));

export type Scope = {
  /** A condition on `t`, with its values. */
  sql: string;
  params: unknown[];
};

/** The rows with these keys. */
export const keyScope = (table: CopiedTable, keys: string[], at = 2): Scope => ({
  sql: `(${names(table.key, "t.")}) in (select ${names(table.key)} from json_populate_recordset(null::"${table.name}", $${at}))`,
  params: [
    JSON.stringify(
      // Postgres has no row with a key it can't hold.
      keys
        .filter((key) => isHoldable(table, key))
        .map((key) => {
          const values = JSON.parse(key) as Key;
          return Object.fromEntries(table.key.map((column, i) => [column, values[i]]));
        }),
    ),
  ],
});

/**
 * Whether Postgres can hold a row's key (a JSON list): no NUL or half of a surrogate pair in its text,
 * and no fraction in a whole number.
 */
export function isHoldable({ wholeKeys }: CopiedTable, key: string) {
  if (/\\u(0000|d[89a-f])/i.test(key)) return false;
  const values = JSON.parse(key) as Key;
  return wholeKeys.every((i) => Number.isInteger(Number(values[i])));
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
