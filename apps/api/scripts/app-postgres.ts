// `pnpm --filter @relayrunner/api app-postgres:staging`: gets staging's Postgres database for the
// app ready (docs/postgres.md), on the same server as its history database.
//
// 1. Makes the `app` database with D1's tables and indexes, or gives it the migrations it doesn't have
//    yet (postgres-migrations.ts). With --reset it drops the database and starts again.
// 2. Adds the foreign keys it doesn't have once staging runs on it (APP_DATABASE in wrangler.jsonc).
//    Before that, the rows are still being copied and can arrive in any order.
// 3. Makes the Hyperdrive configuration the Worker connects through, and prints its id.
//
// STAGING_POSTGRES_URL is the server's direct URL (port 5432), and has to be the PlanetScale branch
// whose id is in STAGING_BRANCH, so a wrong URL can't drop another branch's database. Without a
// CLOUDFLARE_API_TOKEN it skips the last step.
import { readFileSync } from "node:fs";
import { type Client, escapeLiteral } from "pg";
import { parseJsonc } from "./container-images.ts";
import { postgresMigrations } from "./postgres-migrations.ts";
import { createDatabase, migrationNames, postgresSchema } from "./postgres-schema.ts";
import { isBranch, serverClient, serverUrl } from "./postgres-server.ts";

const DATABASE = "app";
const reset = process.argv.includes("--reset");
const HYPERDRIVE = "relayrunner-staging-app";
// As many as the history database's configuration has. Cloudflare's own default is 60, more than a
// small Postgres server has room for.
const CONNECTIONS = 15;

const url = serverUrl("STAGING_POSTGRES_URL");
const config = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")) as {
  account_id: string;
  env: { staging: { vars: { APP_DATABASE?: string } } };
};

const server = await connect();
if (!isBranch(server, process.env.STAGING_BRANCH))
  throw new Error("This isn't the branch in STAGING_BRANCH.");

const { rows, ...schema } = postgresSchema();
const inUse = config.env.staging.vars.APP_DATABASE === "postgres";
try {
  const applied = reset ? undefined : await appliedMigrations();
  if (applied) await migrate(applied);
  else if (reset || !inUse) await build();
  else
    throw new Error("No record of its migrations, and building again would lose staging's rows.");
  if (inUse) await addForeignKeys();
} finally {
  await server.end();
}
if (process.env.CLOUDFLARE_API_TOKEN) console.log(`Hyperdrive: ${await hyperdriveId()}`);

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
    await client.end();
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

async function migrate(applied: string[]) {
  const pending = postgresMigrations(applied);
  if (pending.length === 0) return console.log(`The ${DATABASE} database is up to date.`);
  await inApp(async (client) => {
    for (const { name, statements } of pending) {
      // Until staging runs on it, the copier brings the rows as the migration left them in D1.
      const wanted = statements.filter(({ kind }) => inUse || kind === "schema");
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
  await server.query(`drop database if exists ${DATABASE} with (force)`);
  await server.query(createDatabase(DATABASE));
  // As long as D1 gives a query. And a Worker that stops halfway can't keep its locks.
  await server.query(`alter database ${DATABASE} set statement_timeout = '30s'`);
  await server.query(`alter database ${DATABASE} set idle_in_transaction_session_timeout = '15s'`);
  const statements = [...schema.functions, ...schema.tables, ...schema.indexes];
  // The rows the migrations add. Before staging runs on it, they come from D1 with the others.
  if (inUse) statements.push(...rows);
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
    const missing = schema.foreignKeys.filter(
      (key) => !rows.some(({ conname }) => key.includes(` constraint "${conname}" `)),
    );
    if (missing.length === 0) return;
    await inOneTransaction(client, missing);
    console.log(`Added ${missing.length} foreign keys.`);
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
  const found = configs.find(({ name }) => name === HYPERDRIVE);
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
    name: HYPERDRIVE,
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
