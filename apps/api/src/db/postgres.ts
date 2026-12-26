import type { Client, QueryConfig, QueryResult } from "pg";
import { causedBy, isOverloaded, isRetryable, markUnsaved } from "./errors.ts";

/**
 * Postgres behind D1's API, so the same queries run on either database while the app moves from one
 * to the other (docs/postgres.md). It covers what the app and Drizzle call: prepare/bind/first/all/
 * run/raw, batch, exec and withSession. Connect with pg's `pipeline` option, or every statement
 * waits for the answer to the one before.
 *
 * With `idleMs`, the connections close when nothing has used them for that long, and the next query
 * opens another. A Durable Object can't hibernate while it has one open.
 *
 * It changes as little SQL as it can. A query that only SQLite understands is better rewritten so
 * that both do, and SQLite functions with no rewrite are defined in Postgres (postgres-functions.ts).
 */
export function postgresD1(connect: () => Promise<Client>, idleMs?: number): D1Database {
  type Connection = { client: Promise<Client>; running: number; isWriting: boolean };
  type Work = { isWrite: boolean; start: (connection: Connection) => Promise<void> };
  const connections = new Set<Connection>();
  const waiting: Work[] = [];
  let idle: ReturnType<typeof setTimeout> | undefined;

  const open = () => {
    const connection: Connection = { client: connect(), running: 0, isWriting: false };
    const forget = () => connections.delete(connection);
    // The query that was running gets the error. Unheard, it would also be an uncaught one.
    connection.client.then((client) => client.on("error", forget).on("end", forget), forget);
    connections.add(connection);
    return connection;
  };
  const close = (connection: Connection) => {
    connections.delete(connection);
    connection.client.then((client) => client.end()).catch(() => {});
  };
  // A write's transaction needs a connection to itself. Reads go out together on one.
  const free = (isWrite: boolean) => {
    for (const each of connections) if (!each.isWriting && !(isWrite && each.running)) return each;
    return connections.size < MAX_CONNECTIONS ? open() : undefined;
  };
  // In the order they came, so reads can't keep a write waiting.
  const startWaiting = () => {
    for (let next = waiting[0]; next; next = waiting[0]) {
      const connection = free(next.isWrite);
      if (!connection) return;
      waiting.shift();
      connection.running += 1;
      connection.isWriting = next.isWrite;
      void next.start(connection).then(() => {
        connection.running -= 1;
        connection.isWriting = false;
        startWaiting();
        if (idleMs === undefined || waiting.length > 0) return;
        if ([...connections].some(({ running }) => running)) return;
        clearTimeout(idle);
        idle = setTimeout(() => connections.forEach(close), idleMs);
      });
    }
  };
  const use = <T>(isWrite: boolean, work: (client: Client) => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      clearTimeout(idle);
      const start = async (connection: Connection) => {
        try {
          const client = await connection.client.catch((error) => {
            throw markUnsaved(error);
          });
          resolve(await work(client));
        } catch (error) {
          // After a failover the old primary may keep its connections, and refuse every write on them.
          if (isRetryable(error)) close(connection);
          reject(error);
        }
      };
      waiting.push({ isWrite, start });
      startWaiting();
    });

  /**
   * D1 runs one query at a time. Postgres runs them side by side, so each write is a serializable
   * transaction: when two would end differently than one after the other, Postgres refuses one, and
   * it runs again. A write is a whole statement or batch, so nothing outside it is repeated.
   */
  const write = async (statements: Statement[], rowMode?: "array") => {
    // All of them before the first goes out, so one that can't be sent doesn't split the batch.
    const queries = statements.map((each) => each.query(rowMode));
    for (let tries = 1; ; tries++) {
      try {
        return await use(true, (client) => transaction(client, queries));
      } catch (error) {
        if (tries === MAX_TRIES || !isConflict(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * retryWithinMs(tries)));
      }
    }
  };

  const read = (query: Query) => use(false, (client) => client.query<Row>(query));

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
    query(rowMode?: "array") {
      const query = { text: toPostgresSql(this.sql), values: this.params, rowMode };
      // pg has a type for each row mode, and they answer alike here.
      return { ...query, types: { getTypeParser } } as Query;
    }
    // Reads need no transaction: each sees one moment's data.
    private async send(rowMode?: "array") {
      if (/^\s*select\b/i.test(this.sql)) return read(this.query(rowMode));
      return (await write([this], rowMode))[0]!;
    }
    async all() {
      return answer(await this.send());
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
      return (await this.send("array")).rows;
    }
  }

  const d1 = {
    prepare: (sql: string) => new Statement(sql),
    // D1 runs a batch as one transaction.
    batch: async (statements: Statement[]) => (await write(statements)).map(answer),
    exec: async (sql: string) => {
      await use(true, (client) => client.query(sql));
      return { count: 1, duration: 0 };
    },
    // Reads and writes share one database, so there's no replica to keep up with.
    withSession: () => ({ ...d1, getBookmark: () => null }),
  };
  return d1 as unknown as D1Database;
}

/** A Worker can open six things at a time, and calls to GitHub and the providers count too. */
const MAX_CONNECTIONS = 5;
const MAX_TRIES = 12;
const retryWithinMs = (tries: number) => Math.min(5 * 2 ** tries, 500);

// serialization_failure and deadlock_detected, the two Postgres says to try again.
const isConflict = (error: unknown) => hasCode(error, ["40001", "40P01"]);

const hasCode = (error: unknown, codes: string[]) =>
  codes.includes((error as { code?: string } | undefined)?.code ?? "");

/**
 * Sends one write, and gives its results. The commit goes out behind the
 * statements, without waiting for them: when one fails, Postgres refuses the rest and rolls back.
 *
 * A lone statement goes out right behind the begin too. Were only the begin to fail, the statement
 * would still be saved whole, though not kept apart from other writes. A batch waits, or each of its
 * statements would be saved by itself.
 */
async function transaction(client: Client, queries: Query[]) {
  const begun = client.query("begin isolation level serializable");
  if (queries.length > 1)
    await begun.catch((error) => {
      throw markUnsaved(error);
    });
  const sent = Promise.all(queries.map((query) => client.query<Row>(query)));
  const [begin, results, commit] = await Promise.allSettled([begun, sent, client.query("commit")]);
  if (results.status === "rejected") {
    // A connection that ends at the begin only says why there. Other errors may come after the
    // commit went through, like a connection that was lost.
    const errors = [begin.status === "rejected" && begin.reason, results.reason];
    const refused = errors.find(isRefused);
    throw refused ? markUnsaved(refused) : results.reason;
  }
  if (begin.status === "fulfilled" && commit.status === "rejected") throw commit.reason;
  return results.value;
}

// What comes back instead of running a statement: Postgres is shutting down, starting up or only
// taking reads, or there's no connection to it.
const isRefused = (error: unknown) =>
  hasCode(error, ["57P01", "57P03", "25006"]) ||
  isOverloaded(error) ||
  causedBy(error, /server connection attempt failed/i);

type Row = Record<string, unknown>;
type Query = QueryConfig & { rowMode?: "array" };

const answer = ({ rows, command, rowCount }: QueryResult<Row>) => ({
  success: true as const,
  results: rows,
  meta: meta(command === "SELECT" ? 0 : (rowCount ?? 0)),
});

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
