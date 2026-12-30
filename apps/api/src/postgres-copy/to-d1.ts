import { causedBy } from "../db/errors.ts";
import { log } from "../log.ts";
import {
  CHANGES_AT_ONCE,
  type Key,
  keyScope,
  names,
  type Next,
  PAGE_CHARS,
  type Row,
  Run,
  stringKey,
  Superseded,
} from "./run.ts";
import {
  CHANGES,
  type CopiedTable,
  deletesUnder,
  LET_POSTGRES_GO,
  TABLES,
  WATCH_POSTGRES,
  watchInPostgres,
} from "./tables.ts";

/** How many rows to delete at once, at first and at most. */
const FIRST_DELETES = 500;
const MOST_DELETES = 10_000;

/** A row to copy: its key, and all its values as Postgres writes them in JSON. No row is one that's gone. */
type Entry = { table: CopiedTable; key: string; row: string | null };

/**
 * Copies Postgres back to D1 once the app is on Postgres, so the switch can be undone. Triggers list
 * the changes to every table.
 *
 * D1 can't share a transaction with Postgres, so what's done is noted after D1 has the rows. A run
 * that stops in between only copies them again. Postgres makes the JSON and SQLite reads it, so no
 * number passes through JavaScript.
 */
export class ToD1 extends Run {
  readonly to = "d1";
  /** This run's number in D1, which a run that took over has raised. */
  private number = 0;

  protected isListed = () => true;

  protected async check() {}

  // `finishCopy` came first.
  protected async checkFinished() {}

  protected async watchChanges() {
    // Left by a move to D1 that failed. Never after another request took the lease to go on with it.
    await this.transaction(() => this.client.query(`${WATCH_POSTGRES} ${LET_POSTGRES_GO}`));
    for (const table of await this.unwatched()) {
      // What changed before the triggers were there is unknown, so the table is read from the start.
      await this.client.query("delete from d1_copy.progress where table_name = $1", [table.name]);
      // One table at a time, because it waits for the app's writes to it, and they wait for it.
      await this.client.query(`set local lock_timeout = '5s'; ${watchInPostgres(table)}`);
      log.info("postgres_copy.watching", "Postgres now lists this table's changes", {
        table: table.name,
      });
    }
    await this.recogniseD1();
    // D1's own triggers would list every row copied back.
    const { rows: old } = await this.read(
      "select name from sqlite_master where type = 'trigger' and name glob 'postgres_copy_*'",
    );
    await this.ask(() =>
      this.d1.batch([
        ...old.map(({ name }) => this.d1.prepare(`drop trigger if exists "${name}"`)),
        this.d1.prepare(`drop table if exists ${CHANGES}`),
      ]),
    );
  }

  /** The tables whose changes Postgres doesn't list. */
  protected async unwatched() {
    const { rows } = await this.client.query<{ name: string; triggers: number }>(
      `select c.relname as name, count(*)::int as triggers
        from pg_trigger t join pg_class c on c.oid = t.tgrelid
        where t.tgname like 'd1\\_changes\\_%' and c.relnamespace = current_schema()::regnamespace
        group by 1`,
    );
    const triggers = new Map(rows.map((row) => [row.name, row.triggers]));
    return TABLES.filter(({ name }) => triggers.get(name) !== 3);
  }

  /** A D1 that was emptied or restored since the last run is behind on runs, so it's copied again. */
  protected async recogniseD1() {
    // A run that lost the lease would make the newer one's number look old.
    await this.keepLease();
    const [, answer] = await this.ask(() =>
      this.d1.batch<{ runs: number }>([
        this.d1.prepare(
          "create table if not exists postgres_copy_run (id integer primary key, runs integer not null)",
        ),
        this.d1.prepare(
          "insert into postgres_copy_run values (1, 1) on conflict (id) do update set runs = runs + 1 returning runs",
        ),
      ]),
    );
    const { runs } = answer!.results[0]!;
    this.number = runs;
    // An older run that asked D1 first may only get here now, and would delete the newer one's progress.
    await this.transaction(() =>
      this.client.query(
        `with again as (delete from d1_copy.progress using d1_copy.state where d1_runs >= $1)
          update d1_copy.state set d1_runs = $1`,
        [runs],
      ),
    );
  }

  protected async copyChanges() {
    const { rows } = await this.client.query<{ id: number; table_name: string; row_key: string }>(
      `select id, table_name, row_key from d1_changes.list order by id limit ${CHANGES_AT_ONCE}`,
    );
    if (!rows.length) return 0;
    await this.copyListed(rows);
    // These and no others: one with a lower id may only now be committed.
    await this.client.query("delete from d1_changes.list where id = any($1)", [
      rows.map(({ id }) => id),
    ]);
    this.total.changes += rows.length;
    return rows.length;
  }

  protected async retryLeftovers() {
    const { rows } = await this.client.query<{
      table_name: string;
      row_key: string;
      tried_at: number;
    }>(`select * from d1_copy.leftover order by tried_at limit ${CHANGES_AT_ONCE}`);
    if (!rows.length) return;
    await this.copyListed(rows);
    // One that D1 refused again has a new time.
    await this.client.query(
      `delete from d1_copy.leftover as l using json_populate_recordset(null::d1_copy.leftover, $1) as r
        where (l.table_name, l.row_key, l.tried_at) = (r.table_name, r.row_key, r.tried_at)`,
      [JSON.stringify(rows)],
    );
  }

  /** Makes the listed rows the same as they are now in Postgres. */
  private async copyListed(rows: { table_name: string; row_key: string }[]) {
    const listed = [...Map.groupBy(rows, (row) => row.table_name)].flatMap(([name, each]) => {
      const table = TABLES.find((known) => known.name === name);
      return table
        ? [{ table, keys: [...new Set(each.map((row) => normalKey(row.row_key)))] }]
        : [];
    });
    // All of them at once, unless a table has more rows than fit in memory.
    while (listed.some(({ keys }) => keys.length))
      await this.copyRows(
        listed.map(({ table, keys }) => ({ table, keys: keys.splice(0, table.mostRows) })),
      );
  }

  private async copyRows(listed: { table: CopiedTable; keys: string[] }[]) {
    const entries: Entry[] = [];
    for (const { table, keys } of listed) {
      if (!keys.length) continue;
      const scope = keyScope(table, keys, 1);
      const found = await this.client.query<{ key: string; row: string }>(
        `select ${keyAndRow(table)} from "${table.name}" as t where ${scope.sql}`,
        scope.params,
      );
      const byKey = new Map(found.rows.map(({ key, row }) => [normalKey(key), row]));
      entries.push(...keys.map((key) => ({ table, key, row: byKey.get(key) ?? null })));
    }
    await this.deleteUnder(entries);
    await this.save(entries);
  }

  protected async copyPage({ table, position }: Next) {
    const size = this.pageSize(table);
    const after = position === null ? [] : (JSON.parse(position) as Key);
    const key = names(table.key);
    const { rows: read } = await this.client.query<{ key: string; row: string }>(
      `select ${keyAndRow(table)} from "${table.name}" as t
        ${after.length ? `where (${names(table.key, "t.")}) > (${after.map((_, i) => `$${i + 1}`).join(", ")})` : ""}
        order by ${names(table.key, "t.")} limit ${size}`,
      after,
    );
    const entries: Entry[] = read.map((row) => ({ table, key: normalKey(row.key), row: row.row }));
    const last = read.length === size ? (JSON.parse(entries.at(-1)!.key) as Key) : undefined;
    const marks = table.key.map(() => "?").join(", ");
    const range = [
      ...(after.length ? [`(${key}) > (${marks})`] : []),
      ...(last ? [`(${key}) <= (${marks})`] : []),
      `(${key}) not in (select ${values(table.key.length)} from json_each(?))`,
    ];
    const gone = await this.read(`select ${key} from ${table.pages} where ${range.join(" and ")}`, [
      ...after,
      ...(last ?? []),
      `[${entries.map((entry) => entry.key).join()}]`,
    ]);
    entries.push(...gone.rows.map((row) => ({ table, key: stringKey(table, row), row: null })));
    await this.deleteUnder(entries);
    const { changed, sqlMs } = await this.save(entries);
    const chars = read.reduce((sum, { row }) => sum + row.length, 0);
    this.resize(table, size, read.length, gone.sqlMs + sqlMs, chars);
    await this.savePass(table, last, read.length, await this.unlisted(table, changed));
    this.total.pages += 1;
  }

  /** How many of these rows aren't on the list of changes still to copy. */
  private async unlisted(table: CopiedTable, changed: Set<string>) {
    if (!changed.size) return 0;
    const { rows } = await this.client.query<{ row_key: string }>(
      "select row_key from d1_changes.list where table_name = $1",
      [table.name],
    );
    const listed = new Set(rows.map((row) => normalKey(row.row_key)));
    return [...changed].filter((key) => !listed.has(key)).length;
  }

  /**
   * Deletes the rows that point at rows that are gone, a page at a time. An installation can have
   * hundreds of thousands, and D1 would delete them all in the statement that deletes the
   * installation. That takes longer than a query may, and then every run would stop there. The pages
   * already deleted stay deleted, so a run that stops leaves less for the next one.
   */
  private async deleteUnder(entries: Entry[]) {
    const gone = Map.groupBy(
      entries.filter(({ table, row }) => row === null && table.parent),
      ({ table }) => table,
    );
    for (const [table, each] of gone) {
      const keys = `[${each.map(({ key }) => key).join()}]`;
      // One table at a time, because a row takes all the rows left under it along.
      for (const sql of deletesUnder(table)) {
        let size = FIRST_DELETES;
        for (;;) {
          const [result] = await this.guarded([this.d1.prepare(sql).bind(keys, size)]);
          if (result!.results.length < size) break;
          const factor = Math.min(2, this.pace.pageMs / (result!.meta.duration || 1));
          size = Math.min(MOST_DELETES, Math.max(FIRST_DELETES, Math.floor(size * factor)));
        }
      }
    }
  }

  /** Runs statements on D1 in one transaction, unless a newer run has started. */
  private async guarded(statements: D1PreparedStatement[]) {
    await this.keepLease();
    try {
      const [, , ...results] = await this.timed(() =>
        this.d1.batch<Row>([
          // What an older run had already sent would undo what a newer one saved. `runs` can't be
          // null, so then nothing in the batch is.
          this.d1
            .prepare("update postgres_copy_run set runs = iif(runs = ?, runs, null) where id = 1")
            .bind(this.number),
          this.d1.prepare("pragma defer_foreign_keys = on"),
          ...statements,
        ]),
      );
      return results;
    } catch (error) {
      if (causedBy(error, /postgres_copy_run\.runs/)) throw new Superseded();
      throw error;
    }
  }

  /**
   * Makes D1's rows the same as these, writing only the ones that differ, and answers their keys. It's
   * one transaction, so a row can come before the one it points at. When D1 refuses it, halves find
   * the rows to leave over, such as one whose parent changed later.
   */
  private async save(entries: Entry[]): Promise<{ changed: Set<string>; sqlMs: number }> {
    const changed = new Set<string>();
    if (!entries.length) return { changed, sqlMs: 0 };
    const chars = entries.reduce((sum, { row }) => sum + (row?.length ?? 0), 0);
    if (entries.length === 1 || chars <= PAGE_CHARS / 2) {
      const steps = [...Map.groupBy(entries, ({ table }) => table)].map(([table, each]) =>
        this.steps(table, each),
      );
      try {
        // Every table's deletes come before any table's rows, which may need their unique values.
        const batch = [...steps.flatMap(({ gone }) => gone), ...steps.flatMap(({ rows }) => rows)];
        const results = await this.guarded(batch.map(({ statement }) => statement));
        for (const [i, { table, counts }] of batch.entries()) {
          const keys = results[i]!.results.map((row) => stringKey(table, row));
          if (counts) this.total[counts] += keys.length;
          for (const key of keys) changed.add(key);
        }
        return { changed, sqlMs: results.reduce((sum, { meta }) => sum + meta.duration, 0) };
      } catch (error) {
        if (!isRefused(error)) throw error;
        if (entries.length === 1) {
          await this.leaveOver(entries[0]!.table, [entries[0]!.key], String(error));
          return { changed, sqlMs: 0 };
        }
      }
    }
    const middle = Math.ceil(entries.length / 2);
    const first = await this.save(entries.slice(0, middle));
    const second = await this.save(entries.slice(middle));
    return {
      changed: new Set([...first.changed, ...second.changed]),
      sqlMs: first.sqlMs + second.sqlMs,
    };
  }

  /** The statements that make one table's rows the same as these. */
  private steps(table: CopiedTable, entries: Entry[]) {
    const { name, key, columns } = table;
    const list = `[${entries.flatMap(({ row }) => row ?? []).join()}]`;
    const goneKeys = entries.filter(({ row }) => row === null).map((entry) => entry.key);
    const others = columns.filter((column) => !key.includes(column));
    const step = (sql: string, param: string, counts?: "saved" | "deleted") => ({
      table,
      counts,
      statement: this.d1.prepare(`${sql} returning ${names(key)}`).bind(param),
    });
    const at = (column: string) => `value ->> ${columns.indexOf(column)}`;
    const gone = [];
    if (goneKeys.length)
      gone.push(
        step(
          `delete from "${name}" where (${names(key)}) in (select ${values(key.length)} from json_each(?))`,
          `[${goneKeys.join()}]`,
          "deleted",
        ),
      );
    // Two rows can swap a unique value, so rows that differ are deleted first. Not where other rows
    // point at them, since those would go too.
    if (!table.parent && others.length && goneKeys.length < entries.length)
      gone.push(
        step(
          `delete from "${name}" where (${names(key)}) in (
            select ${names(key, "t.")} from json_each(?) as wanted cross join "${name}" as t
              where ${key.map((column) => `t."${column}" = wanted.${at(column)}`).join(" and ")}
                and (${names(others, "t.")}) is not (${others.map((column) => `wanted.${at(column)}`).join(", ")}))`,
          list,
        ),
      );
    const rows = [];
    if (goneKeys.length < entries.length)
      rows.push(
        step(
          `insert into "${name}" (${names(columns)}) select ${values(columns.length)} from json_each(?) where true
            on conflict (${names(key)}) do ${
              others.length
                ? `update set ${others.map((column) => `"${column}" = excluded."${column}"`).join(", ")}
                    where (${names(others, `"${name}".`)}) is not (${names(others, "excluded.")})`
                : "nothing"
            }`,
          list,
          "saved",
        ),
      );
    return { gone, rows };
  }

  /** Ids in D1 carry on from Postgres's, also after its newest rows were deleted. */
  protected async moveSequences() {
    const { rows } = await this.client.query<{ name: string; last: number }>(
      `select c.table_name as name, s.last_value as last
        from information_schema.columns c join pg_sequences s
          on format('%I.%I', s.schemaname, s.sequencename) = pg_get_serial_sequence(format('%I', c.table_name), c.column_name)
        where c.table_schema = current_schema() and c.is_identity = 'YES' and s.last_value is not null`,
    );
    if (!rows.length) return;
    const list = JSON.stringify(rows.map(({ name, last }) => [name, last]));
    // Only tables that never give an id out twice have a row here.
    await this.ask(() =>
      this.d1
        .prepare(
          `update sqlite_sequence set seq = max(seq, given.last)
            from (select value ->> 0 as name, value ->> 1 as last from json_each(?)) as given
            where given.name = sqlite_sequence.name`,
        )
        .bind(list)
        .run(),
    );
  }
}

/** The values of a JSON list, as columns. */
const values = (count: number) => Array.from({ length: count }, (_, i) => `value ->> ${i}`).join();

const keyAndRow = ({ key, columns }: CopiedTable) =>
  `json_build_array(${names(key, "t.")})::text as key, json_build_array(${names(columns, "t.")})::text as row`;

/** Postgres puts spaces in its JSON lists. */
const normalKey = (key: string) => JSON.stringify(JSON.parse(key));

/** Whether the error is about a row: a constraint, or a value too long for D1. */
const isRefused = (error: unknown) => causedBy(error, /constraint failed|too big|SQLITE_TOOBIG/i);
