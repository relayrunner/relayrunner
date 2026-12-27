import { isRefusedRow, rootCause } from "../db/errors.ts";
import { log } from "../log.ts";
import {
  CHANGES_AT_ONCE,
  type Key,
  keyOf,
  names,
  type Next,
  NOT_UNIQUE,
  type Row,
  Run,
  IS_USED,
  isHoldable,
  keyScope,
  type Scope,
  type Side,
  stringKey,
} from "./run.ts";
import {
  CHANGES,
  type CopiedTable,
  CREATE_CHANGES,
  PENDING_IN_POSTGRES,
  TABLES,
  triggersOf,
  UNWATCH_POSTGRES,
} from "./tables.ts";

/**
 * Copies D1 to Postgres until the switch. Changes to big tables come from the list their triggers
 * write in D1, and small tables are read whole every few minutes. Rows are saved in the same
 * transaction as the progress they're about.
 */
export class ToPostgres extends Run {
  readonly to = "postgres";

  protected isListed = (table: CopiedTable) => this.closing || table.tracked;

  protected async check() {
    const { rows } = await this.client.query(
      "select 1 from pg_constraint where contype = 'f' and connamespace = current_schema()::regnamespace limit 1",
    );
    if (rows.length)
      throw new Error(
        "Add foreign keys after copying: until then a row can come before its parent",
      );
  }

  protected async checkFinished(before: Side | null) {
    if (!before || !(await this.client.query(IS_USED)).rows[0].used) return;
    const { tablesLeft, leftovers } = await this.status();
    const { rows } = tablesLeft.length
      ? { rows: [{ pending: 0 }] }
      : await this.client.query(PENDING_IN_POSTGRES);
    const { pending } = rows[0];
    if (tablesLeft.length || leftovers.length || pending)
      throw new Error(
        `Copying to postgres would lose rows, because the copy the other way isn't finished: ${JSON.stringify({ tablesLeft: tablesLeft.length, leftovers, pending })}`,
      );
  }

  /**
   * Makes sure every big table's triggers are there. Migrations that rebuild a table drop them, and
   * changes since are unknown, so its rows are then copied from the start.
   */
  protected async watchChanges() {
    // Never after `finishCopy` took the lease, since the app then needs these triggers.
    await this.transaction(() => this.client.query(UNWATCH_POSTGRES));
    await this.startClosing();
    const { rows } = await this.read(
      "select name, sql from sqlite_master where name = ? or (type = 'trigger' and name glob 'postgres_copy_*')",
      [CHANGES],
    );
    // The rest isn't in a transaction, and must not undo what `finishCopy` did since.
    await this.keepLease();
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
    const tracked = TABLES.filter(this.isListed);
    const wanted = new Set(tracked.flatMap((table) => [...triggersOf(table).keys()]));
    // A table that's no longer tracked shouldn't keep paying for its triggers.
    const unwanted = [...existing.keys()].filter(
      (name) => name !== CHANGES && !wanted.has(String(name)),
    );
    if (unwanted.length)
      await this.ask(() =>
        this.d1.batch(unwanted.map((name) => this.d1.prepare(`drop trigger if exists "${name}"`))),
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

  /** When closing starts, every table is due again, so the switch comes after a whole comparison. */
  private async startClosing() {
    const { rowCount } = await this.client.query(
      "update d1_copy.state set closing = $1 where closing <> $1",
      [this.closing],
    );
    if (rowCount && this.closing)
      await this.client.query(
        "update d1_copy.progress set position = null, done_at = null, rows = 0, differed = 0",
      );
  }

  protected async copyChanges() {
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

  protected async retryLeftovers() {
    await this.transaction(async () => {
      const { rows } = await this.client.query<{ table_name: string; row_key: string }>(
        `delete from d1_copy.leftover where (table_name, row_key) in (
            select table_name, row_key from d1_copy.leftover order by tried_at limit ${CHANGES_AT_ONCE})
          returning table_name, row_key`,
      );
      await this.copyListed(rows);
    });
  }

  private async copyListed(rows: Row[]) {
    for (const [name, each] of Map.groupBy(rows, (row) => row.table_name)) {
      const table = TABLES.find((known) => known.name === name);
      if (table) await this.copyKeys(table, [...new Set(each.map((row) => String(row.row_key)))]);
    }
  }

  protected async copyPage({ table, position, passes }: Next) {
    const size = this.pageSize(table);
    const after = position === null ? [] : (JSON.parse(position) as Key);
    const key = names(table.key);
    const marks = (from: number) => table.key.map((_, i) => `$${from + i}`).join(", ");
    await this.transaction(async () => {
      const { rows: read, sqlMs } = await this.read(
        `select ${names(table.columns)} from ${table.pages}
          ${after.length ? `where (${key}) > (${after.map(() => "?").join(", ")})` : ""}
          order by ${key} limit ${size}`,
        after,
      );
      const more = read.length === size;
      // A key Postgres can't hold can't mark where the page ends, so its row waits for the next one.
      const end = more
        ? read.findLastIndex((row) => isHoldable(table, stringKey(table, row)))
        : size;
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
    if (!this.isListed(table) || !changed.size) return changed.size;
    const { rows } = await this.read(
      `select row_key from ${CHANGES} where id > ? and table_name = ?`,
      [await this.changePosition(), table.name],
    );
    const listed = new Set(rows.map((row) => JSON.stringify(JSON.parse(String(row.row_key)))));
    return [...changed].filter((key) => !listed.has(key)).length;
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
      // Without rows it's the scope that Postgres refuses, and there's nothing left to halve.
      if (!isRefusedRow(error) || !rows.length) throw error;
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

  protected async moveSequences() {
    const given = await this.sequences();
    const { rows } = await this.client.query<{ table: string; column: string }>(
      `select table_name as table, column_name as column from information_schema.columns
        where table_schema = current_schema() and is_identity = 'YES'`,
    );
    // An id the app got since `finishCopy` took over would be given out twice.
    await this.transaction(async () => {
      for (const { table, column } of rows)
        await this.client.query(
          `select setval(pg_get_serial_sequence($1, $2),
            greatest((select max("${column}") from "${table}"), $3, 0) + 1, false)`,
          [`"${table}"`, column, given.get(table) ?? 0],
        );
    });
  }
}

const normal = (sql: unknown) =>
  String(sql ?? "")
    .toLowerCase()
    .replace(/[\s;]+/g, " ")
    .trim();
