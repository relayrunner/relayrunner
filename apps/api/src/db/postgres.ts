import type { Client, QueryArrayConfig, QueryConfig } from "pg";
import { isRetryable, markUnsaved } from "./errors.ts";

/**
 * Postgres behind D1's API, so the same queries run on either database while the app moves from one
 * to the other (docs/postgres.md). It covers what the app and Drizzle call: prepare/bind/first/all/
 * run/raw, batch, exec and withSession. Connect with pg's `pipeline` option, or every statement
 * waits for the answer to the one before.
 *
 * With `idleMs`, the connection closes when nothing has used it for that long, and the next query
 * opens another. A Durable Object can't hibernate while it has one open.
 *
 * It changes as little SQL as it can. A query that only SQLite understands is better rewritten so
 * that both do, and SQLite functions with no rewrite are defined in Postgres (postgres-functions.ts).
 */
export function postgresD1(connect: () => Promise<Client>, idleMs?: number): D1Database {
  // Opened for the first query, and again for the next one after it drops.
  let connection: Promise<Client> | undefined;
  const connected = () => {
    if (connection) return connection;
    const opening = connect();
    const forget = () => {
      if (connection === opening) connection = undefined;
    };
    // The query that was running gets the error. Unheard, it would also be an uncaught one.
    opening.then((client) => client.on("error", forget).on("end", forget), forget);
    return (connection = opening);
  };
  // After a failover the old primary may keep its connections, and refuse every write on them.
  const leaveIfAway = async (client: Client, error: unknown) => {
    if (!isRetryable(error)) return;
    // Reads sent together fail together, and by the last one there may be a new connection.
    if ((await connection?.catch(() => {})) === client) connection = undefined;
    client.end().catch(() => {});
  };

  let working = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const closeWhenIdle = () => {
    const closing = connection;
    connection = undefined;
    closing?.then((client) => client.end()).catch(() => {});
  };
  const using = async <T>(work: Promise<T>) => {
    working += 1;
    clearTimeout(idle);
    try {
      return await work;
    } finally {
      working -= 1;
      if (!working && idleMs !== undefined) idle = setTimeout(closeWhenIdle, idleMs);
    }
  };

  // One connection, so a write's transaction has to keep every other statement out. Reads only
  // wait for the writes before them, and go out together.
  let lastWrite: Promise<unknown> = Promise.resolve();
  let everything: Promise<unknown> = Promise.resolve();
  const afterWrites = <T>(work: () => Promise<T>): Promise<T> => {
    const next = lastWrite.then(work);
    // Without their rows, which would pile up here until the next write.
    everything = Promise.allSettled([everything, next]).then(() => {});
    return using(next);
  };
  const alone = <T>(work: () => Promise<T>): Promise<T> => {
    const next = everything.then(work);
    everything = lastWrite = next.then(
      () => {},
      () => {},
    );
    return using(next);
  };

  /**
   * D1 runs one query at a time. Postgres runs them side by side, so each write is a serializable
   * transaction: when two would end differently than one after the other, Postgres refuses one, and
   * it runs again. A write is a whole statement or batch, so nothing outside it is repeated.
   */
  const write = <T>(work: (client: Client) => Promise<T>) =>
    alone(async () => {
      for (let tries = 1; ; tries++) {
        const client = await connected().catch((error) => {
          throw markUnsaved(error);
        });
        let committing = false;
        try {
          await client.query("begin isolation level serializable");
          const result = await work(client);
          committing = true;
          await client.query("commit");
          return result;
        } catch (error) {
          // A lost connection has nothing to roll back, and its own error says more.
          await client.query("rollback").catch(() => {});
          // Postgres keeps nothing before the commit. After it, the answer may be all that was lost.
          if (!committing) markUnsaved(error);
          await leaveIfAway(client, error);
          if (tries === MAX_TRIES || !isConflict(error)) throw error;
          await new Promise((resolve) => setTimeout(resolve, Math.random() * retryWithinMs(tries)));
        }
      }
    });

  const read = <T>(work: (client: Client) => Promise<T>) =>
    afterWrites(async () => {
      const client = await connected();
      try {
        return await work(client);
      } catch (error) {
        await leaveIfAway(client, error);
        throw error;
      }
    });

  const run = async (client: Client, statement: Statement) => {
    const { rows, command, rowCount } = await send(client, statement);
    const changes = command === "SELECT" ? 0 : (rowCount ?? 0);
    return { success: true as const, results: rows, meta: meta(changes) };
  };

  class Statement {
    readonly sql: string;
    readonly params: unknown[];
    constructor(sql: string, params: unknown[] = []) {
      this.sql = sql;
      this.params = params;
    }
    bind(...values: unknown[]) {
      return new Statement(this.sql, values.map(toPostgres));
    }
    // Reads need no transaction: each sees one moment's data.
    private send<T>(work: (client: Client) => Promise<T>) {
      return /^\s*select\b/i.test(this.sql) ? read(work) : write(work);
    }
    all() {
      return this.send((client) => run(client, this));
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
      return (await this.send((client) => send(client, this, "array"))).rows;
    }
  }

  const d1 = {
    prepare: (sql: string) => new Statement(sql),
    // D1 runs a batch as one transaction. Its statements go out together, one trip for them all.
    // The begin and the commit don't join them: after a begin that failed, each statement would
    // commit by itself, and a commit already sent leaves no way to tell what a lost connection kept.
    batch: (statements: Statement[]) =>
      write(async (client) => {
        const sent = await Promise.allSettled(statements.map((each) => run(client, each)));
        // Postgres refuses every statement after the one that failed, so the first says why.
        return sent.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
      }),
    exec: (sql: string) =>
      read(async (client) => {
        await client.query(sql);
        return { count: 1, duration: 0 };
      }),
    // Reads and writes share one database, so there's no replica to keep up with.
    withSession: () => ({ ...d1, getBookmark: () => null }),
  };
  return d1 as unknown as D1Database;
}

const MAX_TRIES = 12;
const retryWithinMs = (tries: number) => Math.min(5 * 2 ** tries, 500);

// serialization_failure and deadlock_detected, the two Postgres says to try again.
const isConflict = (error: unknown) =>
  ["40001", "40P01"].includes((error as { code?: string }).code ?? "");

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

// Postgres's numbers for its types, here so that a Worker on D1 doesn't load pg for them.
const BOOL = 16;
// int8, int2, int4, float4, float8 and numeric.
const NUMBERS = new Set([20, 21, 23, 700, 701, 1700]);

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
