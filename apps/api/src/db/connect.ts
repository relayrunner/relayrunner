import type { Client } from "pg";
import type { Bindings, Env } from "../env.ts";
import { log } from "../log.ts";
import { copyingTo } from "../postgres-copy/state.ts";
import { markUnsaved } from "./errors.ts";
import { postgresD1 } from "./postgres.ts";

/** How long to wait for a connection, and for an answer, before giving up. */
const CONNECT_TIMEOUT_MS = 5_000;
// The database stops a query after 30 seconds, as D1 does (scripts/app-postgres.ts). This is for an
// answer that never comes.
const ANSWER_TIMEOUT_MS = 40_000;
/** Long enough to reach from one query to the next, and short for a Durable Object to stay awake. */
const IDLE_MS = 1_000;

/**
 * `env` with `DB` on Postgres when `APP_DATABASE` is `postgres`, and otherwise as it is. When it's
 * `d1`, because the app went back there, D1 first waits for the last rows from Postgres
 * (docs/postgres.md). Call it where Cloudflare hands over the bindings: once for each request, queue
 * batch and cron run, since a Worker can't share a connection between them, and once for each Durable
 * Object, which can. Nothing connects until the first query.
 */
export function withAppDatabase(bindings: Bindings): Env {
  const env = bindings as Env;
  if (!isOnPostgres(env)) {
    if (env.APP_DATABASE !== "d1" || !copiesAppDatabase(env) || complete.has(env.APP_DB!))
      return env;
    return {
      ...env,
      DB: waitingD1(
        env.DB,
        once(() => copyBackFinished(bindings)),
      ),
    };
  }
  // Asked once for connections that open together.
  let finished: Promise<void> | undefined;
  return {
    ...env,
    DB: postgresD1(async () => {
      const client = await connect(env.APP_DB!);
      try {
        await (finished ??= copyFinished(bindings, client));
      } catch (error) {
        finished = undefined;
        client.end().catch(() => {});
        throw error;
      }
      return client;
    }, IDLE_MS),
  };
}

/** Something of the app's database that stays the same between requests, to keep a cache by. */
export const appDatabaseKey = (env: Env): object => (isOnPostgres(env) ? env.APP_DB! : env.DB);

function isOnPostgres(env: Env) {
  if (env.APP_DATABASE !== "postgres") return false;
  // D1 would answer with old rows, and keep new ones the app never sees.
  if (!env.APP_DB) throw new Error("APP_DATABASE is postgres, and there's no APP_DB binding");
  return true;
}

/** Whether this Worker keeps the database the app isn't on a copy of the one it's on. */
export const copiesAppDatabase = ({ APP_DATABASE_COPY, APP_DB }: Bindings) =>
  (APP_DATABASE_COPY === "on" || APP_DATABASE_COPY === "closing") && Boolean(APP_DB);

/** Databases whose copy finished when the app came to or left them, as far as this isolate has seen. */
const complete = new WeakSet<Hyperdrive>();

/**
 * Right after the switch from D1, the first queries wait until the last rows are copied, which
 * whichever comes first does (src/postgres-copy/finish.ts).
 */
async function copyFinished(bindings: Bindings, client: Client) {
  if (!copiesAppDatabase(bindings) || complete.has(bindings.APP_DB!)) return;
  if ((await copyingTo(client)) !== "d1") {
    // Imported here because only the first minutes after the switch need it.
    const { finishCopy } = await import("../postgres-copy/finish.ts");
    await orTryLater(finishCopy(bindings));
  }
  complete.add(bindings.APP_DB!);
}

/** The same the other way, right after going back to D1 (src/postgres-copy/finish-back.ts). */
async function copyBackFinished(bindings: Bindings) {
  const { finishCopyBack } = await import("../postgres-copy/finish-back.ts");
  await orTryLater(finishCopyBack(bindings));
  complete.add(bindings.APP_DB!);
}

/** Whatever went wrong, another try can finish the copy, so the error is worded for isRetryable. */
async function orTryLater(finishing: Promise<boolean>) {
  const cause = await finishing.then(
    (isFinished) => (isFinished ? undefined : "it isn't ready, or another request is at it"),
    (error: unknown) => error,
  );
  if (cause === undefined) return;
  log.warn("postgres_copy.not_finished", "the app waits for the copy's last rows", {
    error: cause,
  });
  throw new Error("Transient issue: the copy to the app's new database isn't finished", { cause });
}

/** Runs `work` for the first caller, and again only when it failed. */
function once(work: () => Promise<void>) {
  let done: Promise<void> | undefined;
  return () =>
    (done ??= work().catch((error) => {
      done = undefined;
      throw error;
    }));
}

/** `d1`, where every query first waits until `ready` is done. */
function waitingD1(d1: D1Database, ready: () => Promise<void>): D1Database {
  const real = new WeakMap<object, D1PreparedStatement>();
  const after =
    <A extends unknown[], T>(run: (...args: A) => Promise<T>) =>
    async (...args: A) => {
      await ready().catch((error) => {
        // The query wasn't sent, so a write can run again too.
        throw markUnsaved(error);
      });
      return run(...args);
    };
  const wrap = (statement: D1PreparedStatement) => {
    const method = (name: "first" | "all" | "run" | "raw") =>
      after((statement[name] as (...args: unknown[]) => Promise<unknown>).bind(statement));
    const waiting = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: method("first"),
      all: method("all"),
      run: method("run"),
      raw: method("raw"),
    } as D1PreparedStatement;
    real.set(waiting, statement);
    return waiting;
  };
  const over = (db: D1Database | D1DatabaseSession) => ({
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: after((statements: D1PreparedStatement[]) =>
      db.batch(statements.map((statement) => real.get(statement)!)),
    ),
  });
  return {
    ...over(d1),
    exec: after((sql: string) => d1.exec(sql)),
    withSession: (start?: string) => {
      // A replica may not have the last rows yet.
      const session = d1.withSession(start === "first-unconstrained" ? "first-primary" : start);
      return { ...over(session), getBookmark: () => session.getBookmark() };
    },
  } as D1Database;
}

async function connect({ connectionString }: Hyperdrive) {
  // Imported here so that a Worker on D1 doesn't load it.
  const { Client } = await import("pg");
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: ANSWER_TIMEOUT_MS,
  });
  await client.connect();
  return client;
}
