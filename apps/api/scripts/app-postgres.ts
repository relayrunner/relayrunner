// Gets the app's Postgres database ready for a deploy (docs/postgres.md). It's on the same server as the
// history database.
//
//   pnpm --filter @relayrunner/api app-postgres staging [--reset]
//   pnpm --filter @relayrunner/api app-postgres production [--create]
//
// 1. Makes the `app` database with D1's tables and indexes, or gives it the migrations it doesn't have
//    yet (postgres-migrations.ts). Production's is only made with --create. --reset drops staging's
//    and starts again.
// 2. Adds the foreign keys it doesn't have. While its rows are still copied from D1 they arrive in any
//    order, so then it leaves the statements in app_migrations.foreign_key, for the copy to run when
//    it finishes (src/postgres-copy).
// 3. Makes the Hyperdrive configuration the Worker connects through, and prints its id.
//
// With --finished, for after a deploy, it first waits until the copy has finished, if the app runs on
// Postgres now.
//
// APP_POSTGRES_URL is the server's direct URL (port 5432). It has to be the target's PlanetScale
// branch, so a wrong URL can't reach another branch's database. Without a CLOUDFLARE_API_TOKEN it
// skips the last step.
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { type Client, escapeLiteral } from "pg";
import { copyingTo } from "../src/postgres-copy/state.ts";
import { parseJsonc } from "./container-images.ts";
import { postgresMigrations } from "./postgres-migrations.ts";
import { createDatabase, migrationNames, postgresSchema } from "./postgres-schema.ts";
import { BRANCHES, endClient, isBranch, serverClient, serverUrl } from "./postgres-server.ts";

const DATABASE = "app";
const HYPERDRIVE = { staging: "relayrunner-staging-app", production: "relayrunner-app" };
// Cloudflare's own default is 60, more than a small Postgres server has room for. Hyperdrive keeps
// them open, and queries wait for one when all are busy. The history database's configuration,
// PlanetScale's own services and this script need some too: at 15, a few clicks took them all.
const CONNECTIONS = 10;
/** On production the new Worker is still being built when this starts. */
const FINISH_MS = 10 * 60_000;

const [target, ...flags] = process.argv.slice(2);
if (target !== "staging" && target !== "production")
  throw new Error("Say which: staging or production.");
const reset = flags.includes("--reset");
if (reset && target === "production") throw new Error("Only staging can be reset.");
const hyperdrive = HYPERDRIVE[target];

const url = serverUrl("APP_POSTGRES_URL");
type Vars = { APP_DATABASE?: string; APP_DATABASE_COPY?: string };
const config = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")) as {
  account_id: string;
  vars: Vars;
  env: { staging: { vars: Vars } };
};
const { vars } = target === "staging" ? config.env.staging : config;
const onPostgres = vars.APP_DATABASE === "postgres";
/** Whether the Worker runs the copier (src/postgres-copy). */
const copies = Boolean(vars.APP_DATABASE_COPY);

const server = await connect();
if (!isBranch(server, BRANCHES[target]))
  throw new Error(`APP_POSTGRES_URL isn't ${target}'s branch.`);

const { rows, ...schema } = postgresSchema();
try {
  await prepare();
} finally {
  await endClient(server);
}

async function prepare() {
  await logConnections();
  const applied = reset ? undefined : await appliedMigrations();
  if (!applied && target === "production" && !flags.includes("--create"))
    return console.log(`The ${DATABASE} database isn't made yet. Make it with --create.`);
  if (applied) {
    await replaceFunctions();
    await migrate(applied);
  } else if (reset || !onPostgres) await build();
  else throw new Error("No record of its migrations, and building again would lose its rows.");
  // After the migrations, because the copy waits for the tables and columns that D1 has.
  if (onPostgres && flags.includes("--finished")) await copyFinished();
  await addForeignKeys();
  if (process.env.CLOUDFLARE_API_TOKEN) console.log(`Hyperdrive: ${await hyperdriveId()}`);
}

/**
 * How many connections the server has room for. Every Hyperdrive config that uses it takes up to its
 * own limit, and the server's own services take some, so check it when a limit changes.
 */
async function logConnections() {
  const { rows } = await server.query<Record<"allowed" | "reserved" | "open" | "ours", number>>(
    `select current_setting('max_connections')::int as allowed,
        current_setting('superuser_reserved_connections')::int
          + current_setting('reserved_connections')::int as reserved,
        count(*)::int as open, count(*) filter (where usename = current_user)::int as ours
      from pg_stat_activity where backend_type = 'client backend'`,
  );
  const { allowed, reserved, open, ours } = rows[0]!;
  console.log(
    `Connections: ${allowed}, ${reserved} reserved. Open: ${open}, ${ours} by this role.`,
  );
}

async function connect(database?: string) {
  const to = new URL(url);
  if (database) to.pathname = database;
  const client = serverClient(to);
  await client.connect();
  return client;
}

async function inApp<T>(work: (client: Client) => Promise<T>) {
  const client = await connect(DATABASE);
  try {
    // An index on a large table can take longer than the app's queries may. Waiting for a lock holds
    // up the app's queries too, so that ends soon.
    await client.query("set statement_timeout = 0; set lock_timeout = '10s'");
    return await work(client);
  } finally {
    await endClient(client);
  }
}

/** The names of the migrations it has, or undefined when it isn't there or wasn't finished. */
async function appliedMigrations() {
  const { rowCount } = await server.query("select 1 from pg_database where datname = $1", [
    DATABASE,
  ]);
  if (!rowCount) return undefined;
  return inApp(async (client) => {
    const { rows } = await client.query("select to_regclass('app_migrations.applied') as made");
    if (!rows[0]!.made) return undefined;
    const applied = await client.query<{ name: string }>("select name from app_migrations.applied");
    return applied.rows.map(({ name }) => name);
  });
}

/** Its functions may be from an older deploy. The aggregates and operators that use them stay. */
async function replaceFunctions() {
  const statements = schema.functions
    .filter((sql) => sql.startsWith("create function "))
    .map((sql) => sql.replace("create function ", "create or replace function "));
  await inApp((client) => inOneTransaction(client, statements));
}

async function migrate(applied: string[]) {
  const pending = postgresMigrations(applied);
  if (pending.length === 0) return console.log(`The ${DATABASE} database is up to date.`);
  await inApp(async (client) => {
    const copying = await isCopying(client);
    for (const { name, statements } of pending) {
      // While rows are copied from D1, they come as the migration left them there.
      const wanted = statements.filter(({ kind }) => !copying || kind === "schema");
      await inOneTransaction(client, [...wanted.map(({ sql }) => sql), recordOf([name])]);
      console.log(`Applied ${name}.`);
    }
  });
}

// Serializable, as the app's own writes are, so neither misses what the other changed.
function inOneTransaction(client: Client, statements: string[]) {
  return client.query(
    ["begin isolation level serializable", ...statements, "commit"].join("\n;\n"),
  );
}

function recordOf(names: string[]) {
  const values = names.map((name) => `(${escapeLiteral(name)})`).join(", ");
  return `insert into app_migrations.applied (name) values ${values}`;
}

async function build() {
  // Without a record of its migrations, it's one that wasn't finished.
  await server.query(`drop database if exists ${DATABASE} with (force)`);
  await server.query(createDatabase(DATABASE));
  // As long as D1 gives a query. And a Worker that stops halfway can't keep its locks.
  await server.query(`alter database ${DATABASE} set statement_timeout = '30s'`);
  await server.query(`alter database ${DATABASE} set idle_in_transaction_session_timeout = '15s'`);
  const statements = [...schema.functions, ...schema.tables, ...schema.indexes];
  // The rows the migrations add. Otherwise they come from D1 with the others.
  if (onPostgres && !copies) statements.push(...rows);
  statements.push(
    // Not one of the app's tables, so it has a schema of its own.
    "create schema app_migrations",
    "create table app_migrations.applied (name text primary key)",
    recordOf(migrationNames()),
  );
  await inApp((client) => inOneTransaction(client, statements));
  console.log(`Built the ${DATABASE} database: ${schema.tables.length} tables.`);
}

async function addForeignKeys() {
  await inApp(async (client) => {
    const { rows } = await client.query<{ conname: string }>(
      "select conname from pg_constraint where contype = 'f'",
    );
    // Not checking the rows that are there takes no time, and new ones are checked from then on.
    const missing = schema.foreignKeys
      .filter((key) => !rows.some(({ conname }) => key.includes(` constraint "${conname}" `)))
      .map((key) => `${key} not valid`);
    if (await isCopying(client))
      return inOneTransaction(client, [
        "create table if not exists app_migrations.foreign_key (sql text primary key)",
        "delete from app_migrations.foreign_key",
        ...missing.map(
          (key) => `insert into app_migrations.foreign_key (sql) values (${escapeLiteral(key)})`,
        ),
      ]);
    if (missing.length) await inOneTransaction(client, missing);
    // Now the rows that were there. One at a time, because it reads the whole table and the app goes on.
    const { rows: unchecked } = await client.query<{ sql: string }>(
      `select format('alter table %s validate constraint %I', conrelid::regclass, conname) as sql
        from pg_constraint where contype = 'f' and not convalidated`,
    );
    for (const { sql } of unchecked) await client.query(sql);
    if (unchecked.length) console.log(`Checked ${unchecked.length} foreign keys.`);
  });
}

/** Whether rows still come from D1: until the app runs on this database and the copy has finished. */
async function isCopying(client: Client) {
  if (!onPostgres) return true;
  const to = await copyingTo(client);
  return to ? to !== "d1" : copies;
}

async function copyFinished() {
  await inApp(async (client) => {
    const until = Date.now() + FINISH_MS;
    while (await isCopying(client)) {
      if (Date.now() > until) throw new Error("The copy from D1 hasn't finished.");
      await setTimeout(2_000);
    }
  });
}

async function hyperdriveId() {
  type Config = {
    id: string;
    name: string;
    origin: { host: string; user: string };
    origin_connection_limit: number;
  };
  const configs = await cloudflare<Config[]>("GET");
  const found = configs.find(({ name }) => name === hyperdrive);
  const { host, port, user } = server;
  // PlanetScale gives each password a role of its own, so a new password is a new user too.
  if (
    found?.origin.host === host &&
    found.origin.user === user &&
    found.origin_connection_limit === CONNECTIONS
  )
    return found.id;
  const origin = {
    scheme: "postgres",
    host,
    port,
    database: DATABASE,
    user,
    password: decodeURIComponent(url.password),
  };
  if (found) {
    await cloudflare("PATCH", { origin, origin_connection_limit: CONNECTIONS }, `/${found.id}`);
    return found.id;
  }
  const made = await cloudflare<{ id: string }>("POST", {
    name: hyperdrive,
    origin,
    origin_connection_limit: CONNECTIONS,
    // An answer from a minute ago would be wrong everywhere the app reads what it just wrote.
    caching: { disabled: true },
  });
  return made.id;
}

async function cloudflare<T>(method: string, body?: object, path = "") {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${config.account_id}/hyperdrive/configs${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
        "content-type": "application/json",
      },
      body: body && JSON.stringify(body),
    },
  );
  const answer = (await response.json()) as { errors?: { message: string }[]; result: T };
  if (!response.ok)
    throw new Error(`Hyperdrive ${method} failed: ${JSON.stringify(answer.errors)}`);
  return answer.result;
}
