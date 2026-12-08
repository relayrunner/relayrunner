// `pnpm --filter @relayrunner/api staging:sync -- <steps>`: keeps the staging D1 database usable
// (docs/staging.md). Steps run in the order given:
//
//   --reset      Drops every table in staging D1, so the migrations can rebuild it from scratch.
//   --tables     Copies the operator tables (TABLE_KINDS in src/db/table-kinds.ts) from production
//                to staging, replacing staging's rows. Production is only read.
//   --operators  Makes staging users operators when their GitHub account is an operator's in
//                production. Run it again after a new operator first signs in to staging.
//
// Talks to D1 over the Cloudflare API with CLOUDFLARE_API_TOKEN (D1 Edit on the RelayRunner
// account). It reads the database ids from wrangler.jsonc and refuses to write to production's.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLEAR_ON_COPY, OPERATOR_TABLES } from "../src/db/table-kinds.ts";
import { parseJsonc } from "./container-images.ts";

type D1Config = { database_id: string };
type Config = {
  account_id: string;
  d1_databases: D1Config[];
  env?: { staging?: { d1_databases?: D1Config[] } };
};

const apiDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const config = parseJsonc(readFileSync(join(apiDir, "wrangler.jsonc"), "utf8")) as Config;
const production = config.d1_databases[0]!.database_id;
const staging = config.env?.staging?.d1_databases?.[0]?.database_id;
if (!staging || staging === production) {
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

/** Staging only: writes never take a database id from anywhere else. */
const write = (sql: string, params: unknown[] = []) => query(staging, sql, params);

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function reset() {
  const tables = await write(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  );
  if (tables.length === 0) return;
  const parents = foreignKeys(tables);
  // SQLite won't drop a table whose foreign key points at a missing table, and D1 doesn't run a
  // multi-statement request as one transaction, so an earlier failed reset can leave such tables.
  // Put back an empty stand-in for each missing parent, then drop children before parents.
  const stubs = new Map<string, Set<string>>();
  for (const refs of parents.values()) {
    for (const [table, columns] of refs) {
      if (parents.has(table)) continue;
      const stub = stubs.get(table) ?? new Set<string>();
      for (const column of columns) stub.add(column);
      stubs.set(table, stub);
    }
  }
  for (const [table, columns] of stubs) {
    parents.set(table, new Map());
    const list = columns.size > 0 ? [...columns] : ["id"];
    await write(`CREATE TABLE IF NOT EXISTS ${quote(table)} (${list.map(quote).join(", ")})`);
  }
  await write(
    [
      "PRAGMA defer_foreign_keys = on",
      ...dropOrder(parents).map((name) => `DROP TABLE IF EXISTS ${quote(name)}`),
    ].join(";\n"),
  );
  console.log(`Dropped ${parents.size} tables from staging.`);
}

/** Each table's foreign keys: referenced table -> referenced columns. */
function foreignKeys(tables: Row[]): Map<string, Map<string, string[]>> {
  const result = new Map<string, Map<string, string[]>>();
  const strip = (part: string) => part.trim().replace(/^[`"[]|[`"\]]$/g, "");
  for (const { name, sql } of tables) {
    const refs = new Map<string, string[]>();
    for (const match of String(sql ?? "").matchAll(
      /REFERENCES\s+([`"[]?[^`"\]\s(]+[`"\]]?)\s*(?:\(([^)]*)\))?/gi,
    )) {
      const table = strip(match[1]!);
      if (table === name) continue;
      const columns = (match[2] ?? "").split(",").map(strip).filter(Boolean);
      refs.set(table, [...(refs.get(table) ?? []), ...columns]);
    }
    result.set(String(name), refs);
  }
  return result;
}

/** Table names ordered so every table comes before the tables its foreign keys reference. */
function dropOrder(parents: Map<string, Map<string, string[]>>): string[] {
  const order: string[] = [];
  const remaining = new Set(parents.keys());
  while (remaining.size > 0) {
    // A table nobody left still references can go now; on a cycle, take any table.
    const next =
      [...remaining].find(
        (name) => ![...remaining].some((other) => parents.get(other)!.has(name)),
      ) ?? [...remaining][0]!;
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
    `UPDATE user SET role = 'operator' WHERE id IN (SELECT user_id FROM account WHERE provider_id = 'github' AND account_id IN (${ids.map(() => "?").join(", ")}))`,
    ids,
  );
  console.log(`Production has ${ids.length} operators; matching staging users are operators now.`);
}

const steps: Record<string, () => Promise<void>> = {
  "--reset": reset,
  "--tables": copyTables,
  "--operators": promoteOperators,
};
const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.length === 0 || args.some((arg) => !steps[arg])) {
  throw new Error(`Pass one or more of ${Object.keys(steps).join(", ")}.`);
}
for (const arg of args) await steps[arg]!();
