import { Client } from "pg";
import { postgresSchema } from "../scripts/postgres-schema.ts";
import { postgresD1 } from "./db/postgres.ts";

/**
 * Where the API's tests find a Postgres server to run on instead of an in-memory D1
 * (docs/postgres.md). Unset, they use D1. Each test gets its own database on it.
 */
export const testPostgresUrl = process.env.TEST_POSTGRES_URL;

const PREFIX = "relayrunner_test_";
const TEMPLATE = `${PREFIX}template`;

const urlOf = (database: string) => {
  const url = new URL(testPostgresUrl!);
  url.pathname = database;
  return url.href;
};

export async function connect(connectionString: string) {
  const client = new Client({ connectionString, pipeline: true });
  // Dropping a database ends its connections, which is no test's business.
  client.on("error", () => {});
  await client.connect();
  return client;
}

/** Runs once before the tests (vitest.config.ts): makes the database every test copies. */
export async function setup() {
  await dropTestDatabases();
  const admin = await connect(testPostgresUrl!);
  // Text sorts and compares byte by byte, as in D1, whatever the server's own language.
  await admin.query(`create database ${TEMPLATE} template template0 encoding 'UTF8' locale 'C'`);
  await admin.end();
  const template = await connect(urlOf(TEMPLATE));
  for (const statement of Object.values(postgresSchema()).flat()) await template.query(statement);
  await template.end();
  return dropTestDatabases;
}

async function dropTestDatabases() {
  const admin = await connect(testPostgresUrl!);
  const { rows } = await admin.query<{ datname: string }>(
    "select datname from pg_database where starts_with(datname, $1)",
    [PREFIX],
  );
  for (const { datname } of rows) await admin.query(`drop database ${datname} with (force)`);
  await admin.end();
}

let admin: Promise<Client> | undefined;
let made = 0;
let usedBy: string | undefined;
const names: string[] = [];

/** A new database with every table, behind D1's API. The ones earlier files made are dropped. */
export async function createTestPostgres(testFile: string | undefined) {
  const server = await (admin ??= connect(testPostgresUrl!));
  const done = usedBy === testFile ? [] : names.splice(0);
  usedBy = testFile;
  const name = `${PREFIX}${process.pid}_${process.env.VITEST_POOL_ID}_${(made += 1)}`;
  names.push(name);
  for (const old of done) await server.query(`drop database ${old} with (force)`);
  await server.query(`create database ${name} template ${TEMPLATE} strategy file_copy`);
  return postgresD1(() => connect(urlOf(name)));
}

/** Another connection to the database this worker made last, for a test where two requests race. */
export function connectAgain(open = connect, idleMs?: number) {
  const url = urlOf(names.at(-1)!);
  return postgresD1(() => open(url), idleMs);
}
