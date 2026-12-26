import { types, type Client, type QueryArrayConfig, type QueryConfig } from "pg";

/**
 * Postgres behind D1's API, so the same queries run on either database while the app moves from one
 * to the other (docs/postgres.md). Only tests use it so far. It covers what the app and Drizzle
 * call: prepare/bind/first/all/run/raw, batch, exec and withSession.
 *
 * It changes as little SQL as it can. A query that only SQLite understands is better rewritten so
 * that both do, and SQLite functions with no rewrite are defined in Postgres (postgres-functions.ts).
 */
export function postgresD1(client: Client): D1Database {
  // One connection, so a batch's transaction has to keep other statements out.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work);
    last = next.catch(() => {});
    return next;
  };

  const run = async (statement: Statement) => {
    const { rows, command, rowCount } = await send(client, statement);
    const changes = command === "SELECT" ? 0 : (rowCount ?? 0);
    return { success: true as const, results: rows, meta: meta(changes) };
  };

  class Statement {
    constructor(
      readonly sql: string,
      readonly params: unknown[] = [],
    ) {}
    bind(...values: unknown[]) {
      return new Statement(this.sql, values.map(toPostgres));
    }
    all() {
      return inTurn(() => run(this));
    }
    run() {
      return this.all();
    }
    async first(column?: string) {
      const row = (await this.all()).results[0];
      if (!row) return null;
      return column === undefined ? row : row[column];
    }
    async raw() {
      return (await inTurn(() => send(client, this, "array"))).rows;
    }
  }

  const d1 = {
    prepare: (sql: string) => new Statement(sql),
    // D1 runs a batch as one transaction.
    batch: (statements: Statement[]) =>
      inTurn(async () => {
        await client.query("begin");
        try {
          const results = [];
          for (const statement of statements) results.push(await run(statement));
          await client.query("commit");
          return results;
        } catch (error) {
          await client.query("rollback");
          throw error;
        }
      }),
    exec: (sql: string) =>
      inTurn(async () => {
        await client.query(sql);
        return { count: 1, duration: 0 };
      }),
    // Reads and writes share one database, so there's no replica to keep up with.
    withSession: () => ({ ...d1, getBookmark: () => null }),
  };
  return d1 as unknown as D1Database;
}

type Row = Record<string, unknown>;
type Sent = { sql: string; params: unknown[] };

function send(client: Client, statement: Sent): Promise<Result<Row>>;
function send(client: Client, statement: Sent, rowMode: "array"): Promise<Result<unknown[]>>;
function send(client: Client, { sql, params }: Sent, rowMode?: "array") {
  const query = { text: toPostgresSql(sql), values: params, types: { getTypeParser }, rowMode };
  return client.query(query as QueryConfig | QueryArrayConfig);
}
type Result<R> = {
  rows: R[];
  command: string;
  rowCount: number | null;
};

// A string, a quoted name, a comment or a placeholder: whichever starts first.
const TOKENS = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--[^\n]*|\?(\d*)/g;

/** SQL written for D1, as Postgres takes it. */
export function toPostgresSql(sql: string) {
  let params = 0;
  const done = sql
    .replace(TOKENS, (token: string, position: string) => {
      if (token[0] === "`") return `"${token.slice(1, -1)}"`;
      if (token[0] !== "?") return token;
      return `$${position || (params += 1)}`;
    })
    // Postgres calls a row's place in its table ctid. It moves with each update, so only use rowid
    // within one statement. Postgres also picks its own indexes.
    .replace(/\browid\b/g, "ctid")
    .replace(/ (?:indexed by \w+|not indexed)/g, "")
    // Drizzle names the table too, which only SQLite allows.
    .replace(
      /\bon conflict \(([^)]*)\)/gi,
      (_, columns: string) => `on conflict (${columns.replace(/"[^"]+"\.(?=")/g, "")})`,
    );
  // Drizzle writes null for an id the database picks.
  return /^insert into "\w+" \("id", /.test(done)
    ? done.replace(/(\bvalues |\), )\(null, /g, "$1(default, ")
    : done;
}

function toPostgres(value: unknown) {
  if (value === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
  // As D1 takes them. Postgres reads "1" and "0" as a boolean or a number, whichever the column is.
  if (typeof value === "boolean") return value ? "1" : "0";
  return value;
}

const { BOOL, INT2, INT4, INT8, FLOAT4, FLOAT8, NUMERIC } = types.builtins;
const NUMBERS = new Set<number>([INT2, INT4, INT8, FLOAT4, FLOAT8, NUMERIC]);

// Values as D1 gives them: booleans as 1 and 0, JSON as text.
const getTypeParser = (type: number) => (value: string) => {
  if (NUMBERS.has(type)) return Number(value);
  if (type === BOOL) return value === "t" ? 1 : 0;
  return value;
};

const meta = (changes: number) => ({
  changes,
  changed_db: changes > 0,
  duration: 0,
  last_row_id: 0,
  rows_read: 0,
  rows_written: changes,
  size_after: 0,
});
