import type { Client } from "pg";
import type { Bindings, Env } from "../env.ts";
import { copyingTo } from "../postgres-copy/state.ts";
import { postgresD1 } from "./postgres.ts";

/** How long to wait for a connection, and for an answer, before giving up. */
const CONNECT_TIMEOUT_MS = 5_000;
// The database stops a query after 30 seconds, as D1 does (scripts/app-postgres.ts). This is for an
// answer that never comes.
const ANSWER_TIMEOUT_MS = 40_000;
/** Long enough to reach from one query to the next, and short for a Durable Object to stay awake. */
const IDLE_MS = 1_000;

/**
 * `env` with `DB` on Postgres when `APP_DATABASE` says so, and otherwise as it is
 * (docs/postgres.md). Call it where Cloudflare hands over the bindings: once for each request, queue
 * batch and cron run, since a Worker can't share a connection between them, and once for each Durable
 * Object, which can. Nothing connects until the first query.
 */
export function withAppDatabase(bindings: Bindings): Env {
  const env = bindings as Env;
  if (!isOnPostgres(env)) return env;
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

/** Databases with every row from D1, as far as this isolate has seen. */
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
    // Worded so that isRetryable takes it.
    if (!(await finishCopy(bindings)))
      throw new Error("Transient issue: the copy from D1 to Postgres isn't finished");
  }
  complete.add(bindings.APP_DB!);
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
