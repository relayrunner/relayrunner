// `pnpm --filter @relayrunner/api app-postgres:staging`: gets staging's Postgres database for the
// app ready (docs/postgres.md), on the same server as its history database.
//
// 1. Makes the `app` database with D1's tables and indexes. When D1's migrations have changed since,
//    it drops the database and starts again, because staging's rows can be copied from D1 again.
// 2. Adds the foreign keys once staging runs on it (APP_DATABASE in wrangler.jsonc). Before that,
//    the rows are still being copied and can arrive in any order.
// 3. Makes the Hyperdrive configuration the Worker connects through, and prints its id.
//
// STAGING_POSTGRES_URL is the server's direct URL (port 5432), and has to be the PlanetScale branch
// whose id is in STAGING_BRANCH, so a wrong URL can't drop another branch's database. Without a
// CLOUDFLARE_API_TOKEN it skips the last step.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { parseJsonc } from "./container-images.ts";
import { postgresSchema } from "./postgres-schema.ts";

const DATABASE = "app";
const HYPERDRIVE = "relayrunner-staging-app";

// Checked first because the error for a malformed URL would print it, password included.
if (!URL.canParse(process.env.STAGING_POSTGRES_URL ?? ""))
  throw new Error("Set STAGING_POSTGRES_URL to the server's direct URL.");
const url = new URL(process.env.STAGING_POSTGRES_URL!);
// It means the system's certificates, which Node already uses, but pg would look for a file.
if (url.searchParams.get("sslrootcert") === "system") url.searchParams.delete("sslrootcert");

const config = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")) as {
  account_id: string;
  env: { staging: { vars: { APP_DATABASE?: string } } };
};

const server = await connect();
// PlanetScale's usernames are `<role>.<branch id>`. Read from the client, since a URL's query can
// override the name in it.
const branch = server.user?.split(".")[1];
const allowed = branch
  ? branch === process.env.STAGING_BRANCH
  : ["localhost", "127.0.0.1"].includes(server.host);
if (!allowed) throw new Error("This isn't the branch in STAGING_BRANCH.");

// Without the rows the migrations add, which come from D1 with the others.
const { rows: _, ...schema } = postgresSchema();
const version = createHash("sha256").update(JSON.stringify(schema)).digest("hex").slice(0, 16);
try {
  if ((await builtVersion()) === version) console.log(`The ${DATABASE} database is up to date.`);
  else await build();
  if (config.env.staging.vars.APP_DATABASE === "postgres") await addForeignKeys();
} finally {
  await server.end();
}
if (process.env.CLOUDFLARE_API_TOKEN) console.log(`Hyperdrive: ${await hyperdriveId()}`);

async function connect(database?: string) {
  const to = new URL(url);
  if (database) to.pathname = database;
  const client = new pg.Client({ connectionString: to.href, connectionTimeoutMillis: 15_000 });
  await client.connect();
  return client;
}

async function inApp<T>(work: (client: pg.Client) => Promise<T>) {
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

async function build() {
  await server.query(`drop database if exists ${DATABASE} with (force)`);
  // Text sorts and compares byte by byte, as in D1, whatever the server's own language.
  await server.query(`create database ${DATABASE} template template0 encoding 'UTF8' locale 'C'`);
  // As long as D1 gives a query. And a Worker that stops halfway can't keep its locks.
  await server.query(`alter database ${DATABASE} set statement_timeout = '30s'`);
  await server.query(`alter database ${DATABASE} set idle_in_transaction_session_timeout = '15s'`);
  await inApp(async (client) => {
    for (const statement of [...schema.functions, ...schema.tables, ...schema.indexes])
      await client.query(statement);
    await client.query(`comment on schema public is '${version}'`);
  });
  console.log(`Built the ${DATABASE} database: ${schema.tables.length} tables.`);
}

async function addForeignKeys() {
  await inApp(async (client) => {
    const { rowCount } = await client.query("select 1 from pg_constraint where contype = 'f'");
    if (rowCount) return;
    await client.query("begin");
    for (const statement of schema.foreignKeys) await client.query(statement);
    await client.query("commit");
    console.log(`Added ${schema.foreignKeys.length} foreign keys.`);
  });
}

async function hyperdriveId() {
  const found = (await cloudflare<{ id: string; name: string }[]>("GET")).find(
    ({ name }) => name === HYPERDRIVE,
  );
  if (found) return found.id;
  const made = await cloudflare<{ id: string }>("POST", {
    name: HYPERDRIVE,
    origin: {
      scheme: "postgres",
      host: server.host,
      port: server.port,
      database: DATABASE,
      user: server.user,
      password: decodeURIComponent(url.password),
    },
    // An answer from a minute ago would be wrong everywhere the app reads what it just wrote.
    caching: { disabled: true },
  });
  return made.id;
}

async function cloudflare<T>(method: string, body?: object) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${config.account_id}/hyperdrive/configs`,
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
