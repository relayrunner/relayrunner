// `pnpm --filter @relayrunner/api app-postgres:staging`: gets staging's Postgres database for the
// app ready (docs/postgres.md), on the same server as its history database.
//
// 1. Makes the `app` database with D1's tables and indexes. When D1's migrations have changed since,
//    it drops the database and starts again, because staging's rows can be copied from D1 again.
//    Once staging runs on it they can't, so then it stops instead. It also stops after staging went
//    back to D1, until the copier has turned around: some rows may not be copied back yet. With
//    --reset it always starts again.
// 2. Adds the foreign keys once staging runs on it (APP_DATABASE in wrangler.jsonc). Before that,
//    the rows are still being copied and can arrive in any order.
// 3. Makes the Hyperdrive configuration the Worker connects through, and prints its id.
//
// STAGING_POSTGRES_URL is the server's direct URL (port 5432), and has to be the PlanetScale branch
// whose id is in STAGING_BRANCH, so a wrong URL can't drop another branch's database. Without a
// CLOUDFLARE_API_TOKEN it skips the last step.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Client } from "pg";
import { parseJsonc } from "./container-images.ts";
import { createDatabase, postgresSchema } from "./postgres-schema.ts";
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
const version = createHash("sha256").update(JSON.stringify(schema)).digest("hex").slice(0, 16);
const inUse = config.env.staging.vars.APP_DATABASE === "postgres";
try {
  const upToDate = (await builtVersion()) === version;
  if (reset) await build();
  else if (upToDate) console.log(`The ${DATABASE} database is up to date.`);
  else if (inUse)
    throw new Error("D1's migrations changed, and building again would lose staging's rows.");
  else if (await isCopiedToD1())
    throw new Error(
      "The copy back to D1 may not be finished, and building again would lose the rest (docs/postgres.md).",
    );
  else await build();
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
    return await work(client);
  } finally {
    await client.end();
  }
}

/** The version the database was built from, or undefined when it isn't there or wasn't finished. */
async function builtVersion() {
  const { rowCount } = await server.query("select 1 from pg_database where datname = $1", [
    DATABASE,
  ]);
  if (!rowCount) return undefined;
  return inApp(async (client) => {
    const { rows } = await client.query<{ version: string | null }>(
      "select obj_description('public'::regnamespace, 'pg_namespace') as version",
    );
    return rows[0]!.version;
  });
}

/** Whether the copier (src/postgres-copy) last ran while staging was on this database. */
async function isCopiedToD1() {
  const { rowCount } = await server.query("select 1 from pg_database where datname = $1", [
    DATABASE,
  ]);
  if (!rowCount) return false;
  return inApp(async (client) => {
    const { rows } = await client.query<{ state: string | null }>(
      "select to_regclass('d1_copy.state') as state",
    );
    if (!rows[0]!.state) return false;
    const { rowCount: toD1 } = await client.query(
      "select 1 from d1_copy.state where copying_to = 'd1'",
    );
    return toD1 === 1;
  });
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
  await inApp(async (client) => {
    await client.query(statements.join(";\n"));
    await client.query(`comment on schema public is '${version}'`);
  });
  console.log(`Built the ${DATABASE} database: ${schema.tables.length} tables.`);
}

async function addForeignKeys() {
  await inApp(async (client) => {
    const { rowCount } = await client.query("select 1 from pg_constraint where contype = 'f'");
    if (rowCount) return;
    // Sent together they're one transaction, so it's all of them or none.
    await client.query(schema.foreignKeys.join(";\n"));
    console.log(`Added ${schema.foreignKeys.length} foreign keys.`);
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
