// `pnpm --filter @relayrunner/api staging:sync -- <steps>`: keeps staging's database usable
// (docs/staging.md). Steps run in the order given:
//
//   --reset      Drops every table in staging D1, so the migrations can rebuild it from scratch.
//                Its Postgres database has a reset of its own (app-postgres.ts).
//   --tables     Copies the operator tables (TABLE_KINDS in src/db/table-kinds.ts) from production
//                to staging, replacing staging's rows. Production is only read.
//   --operators  Makes staging users operators when their GitHub account is an operator's in
//                production. Run it again after a new operator first signs in to staging.
//   --credits    Tops up every staging workspace's balance to STAGING_BALANCE_USD when it's below
//                STAGING_BALANCE_FLOOR_USD. Staging has no Stripe, and holds keep partner jobs off a
//                workspace that can't pay, so this is how staging pays for jobs on the mock provider.
//
// Talks to D1 over the Cloudflare API with CLOUDFLARE_API_TOKEN (D1 Edit on the RelayRunner
// account). It reads the database ids from wrangler.jsonc and refuses to write to production's. Once
// staging runs on Postgres (APP_DATABASE there), the other steps write to that instead, with the
// same STAGING_POSTGRES_URL and STAGING_BRANCH as app-postgres.ts.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLEAR_ON_COPY, OPERATOR_TABLES } from "../src/db/table-kinds.ts";
import { postgresD1 } from "../src/db/postgres.ts";
import { parseJsonc } from "./container-images.ts";
import { isBranch, serverClient, serverUrl } from "./postgres-server.ts";

type D1Config = { database_id: string };
type Config = {
  account_id: string;
  d1_databases: D1Config[];
  env?: { staging?: { d1_databases?: D1Config[]; vars?: { APP_DATABASE?: string } } };
};

const apiDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const config = parseJsonc(readFileSync(join(apiDir, "wrangler.jsonc"), "utf8")) as Config;
const production = config.d1_databases[0]!.database_id;
const staging = config.env?.staging?.d1_databases?.[0]?.database_id ?? production;
if (staging === production) {
  throw new Error("wrangler.jsonc needs env.staging.d1_databases, apart from production's.");
}

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error("Set CLOUDFLARE_API_TOKEN (D1 Edit on the RelayRunner account).");

type Row = Record<string, unknown>;

async function query(database: string, sql: string, params: unknown[] = []): Promise<Row[]> {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${config.account_id}/d1/database/${database}/query`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sql, params }),
    },
  );
  const body = (await response.json()) as {
    success: boolean;
    errors?: { message: string }[];
    result?: { results: Row[] }[];
  };
  if (!response.ok || !body.success) {
    throw new Error(`D1 query failed (${sql.slice(0, 80)}): ${JSON.stringify(body.errors)}`);
  }
  return body.result?.[0]?.results ?? [];
}

const postgres =
  config.env?.staging?.vars?.APP_DATABASE === "postgres"
    ? postgresD1(async () => {
        const url = serverUrl("STAGING_POSTGRES_URL");
        url.pathname = "app";
        const client = serverClient(url);
        if (!isBranch(client, process.env.STAGING_BRANCH))
          throw new Error("This isn't the branch in STAGING_BRANCH.");
        await client.connect();
        return client;
        // Closes the connection when the steps are done, so the script can end.
      }, 100)
    : undefined;

/** The database staging's app is on: writes never take one from anywhere else. */
const write = async (sql: string, params: unknown[] = []) =>
  postgres
    ? (
        await postgres
          .prepare(sql)
          .bind(...params)
          .all<Row>()
      ).results
    : query(staging, sql, params);

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function reset() {
  const tables = await query(
    staging,
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  );
  if (tables.length === 0) return;
  const statements = dropStatements(foreignKeys(tables));
  // One request, so deferring foreign keys covers every drop.
  await query(staging, ["PRAGMA defer_foreign_keys = on", ...statements].join(";\n"));
  console.log(`Dropped ${tables.length} tables from staging.`);
}

/**
 * SQLite won't drop a table whose foreign key points at a table that's already gone. So drop
 * children before parents, and where that can't hold (a cycle such as workspace and
 * github_installation, or a missing table left by an old schema), put back an empty stand-in
 * for the missing parent first and drop the stand-ins last.
 */
function dropStatements(parents: Map<string, Map<string, string[][]>>): string[] {
  const statements: string[] = [];
  const existing = new Set(parents.keys());
  const stubs = new Set<string>();
  for (const table of dropOrder(parents)) {
    for (const [parent, keys] of parents.get(table)!) {
      if (existing.has(parent)) continue;
      const columns = [...new Set(keys.flat())];
      const unique = keys
        .filter((key) => key.length > 0)
        .map((key) => `UNIQUE (${key.map(quote).join(", ")})`);
      const body = [...(columns.length > 0 ? columns : ["rowid_stub"]).map(quote), ...unique].join(
        ", ",
      );
      statements.push(`CREATE TABLE ${quote(parent)} (${body})`);
      existing.add(parent);
      stubs.add(parent);
    }
    statements.push(`DROP TABLE IF EXISTS ${quote(table)}`);
    existing.delete(table);
  }
  for (const stub of stubs) statements.push(`DROP TABLE IF EXISTS ${quote(stub)}`);
  return statements;
}

/** Each table's foreign keys: referenced table -> the referenced column lists. */
function foreignKeys(tables: Row[]): Map<string, Map<string, string[][]>> {
  const result = new Map<string, Map<string, string[][]>>();
  const strip = (part: string) => part.trim().replace(/^[`"[]|[`"\]]$/g, "");
  for (const { name, sql } of tables) {
    const refs = new Map<string, string[][]>();
    for (const match of String(sql ?? "").matchAll(
      /REFERENCES\s+([`"[]?[^`"\]\s(]+[`"\]]?)\s*(?:\(([^)]*)\))?/gi,
    )) {
      const table = strip(match[1]!);
      if (table === name) continue;
      const columns = (match[2] ?? "").split(",").map(strip).filter(Boolean);
      refs.set(table, [...(refs.get(table) ?? []), columns]);
    }
    result.set(String(name), refs);
  }
  return result;
}

/** Table names ordered so every table comes before the tables its foreign keys reference. */
function dropOrder(parents: Map<string, Map<string, string[][]>>): string[] {
  const order: string[] = [];
  const remaining = new Set(parents.keys());
  while (remaining.size > 0) {
    // A table nobody left still references can go now. On a cycle, take one that's in it (it
    // still references a remaining table), so a plain parent such as user isn't dropped early.
    const candidates = [...remaining];
    const next =
      candidates.find((name) => !candidates.some((other) => parents.get(other)!.has(name))) ??
      candidates.find((name) => candidates.some((other) => parents.get(name)!.has(other))) ??
      candidates[0]!;
    order.push(next);
    remaining.delete(next);
  }
  return order;
}

async function copyTables() {
  for (const table of OPERATOR_TABLES) {
    const rows = await query(production, `SELECT * FROM ${quote(table)}`);
    await write(`DELETE FROM ${quote(table)}`);
    for (const row of rows) {
      for (const column of CLEAR_ON_COPY[table] ?? []) row[column] = null;
      const columns = Object.keys(row);
      await write(
        `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        columns.map((column) => row[column]),
      );
    }
    console.log(`Copied ${rows.length} rows of ${table}.`);
  }
}

async function promoteOperators() {
  const operators = await query(
    production,
    "SELECT a.account_id FROM account a JOIN user u ON u.id = a.user_id WHERE u.role = 'operator' AND a.provider_id = 'github'",
  );
  const ids = operators.map((row) => String(row.account_id));
  if (ids.length === 0) return;
  await write(
    `UPDATE "user" SET role = 'operator' WHERE id IN (SELECT user_id FROM account WHERE provider_id = 'github' AND account_id IN (${ids.map(() => "?").join(", ")}))`,
    ids,
  );
  console.log(`Production has ${ids.length} operators; matching staging users are operators now.`);
}

const STAGING_BALANCE_USD = 25;
const STAGING_BALANCE_FLOOR_USD = 10;

async function topUpBalances() {
  const workspaces = await write(
    `SELECT w.id, gi.account_id,
       coalesce((SELECT sum(amount_micros) FROM balance_credit WHERE workspace_id = w.id), 0)
       - coalesce((SELECT sum(amount_micros) FROM receipt WHERE workspace_id = w.id), 0) AS balance
     FROM workspace w JOIN github_installation gi ON gi.id = w.installation_id`,
  );
  const now = Date.now();
  let toppedUp = 0;
  for (const row of workspaces) {
    const balance = Number(row.balance);
    if (balance >= STAGING_BALANCE_FLOOR_USD * 1_000_000) continue;
    const id = `staging-${String(row.id)}-${now}`;
    await write(
      "INSERT INTO balance_credit (id, workspace_id, github_account_id, amount_micros, source, idempotency_key, created_at) VALUES (?, ?, ?, ?, 'staging', ?, ?)",
      [id, row.id, row.account_id, STAGING_BALANCE_USD * 1_000_000 - balance, id, now],
    );
    toppedUp += 1;
  }
  console.log(
    `Topped up ${toppedUp} of ${workspaces.length} staging workspaces to $${STAGING_BALANCE_USD}.`,
  );
}

const steps: Record<string, () => Promise<void>> = {
  "--reset": reset,
  "--tables": copyTables,
  "--operators": promoteOperators,
  "--credits": topUpBalances,
};
const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.length === 0 || args.some((arg) => !steps[arg])) {
  throw new Error(`Pass one or more of ${Object.keys(steps).join(", ")}.`);
}
for (const arg of args) await steps[arg]!();
