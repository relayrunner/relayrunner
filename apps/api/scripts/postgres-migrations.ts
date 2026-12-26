import { existsSync, readFileSync } from "node:fs";
import { toPostgresSql } from "../src/db/postgres.ts";
import { migratedDatabase, migrationNames, readMigration } from "./postgres-schema.ts";

const byHand = new URL("../migrations-postgres/", import.meta.url);

/** `rows` changes the tables' rows. */
type Statement = { kind: "schema" | "rows"; sql: string };

/**
 * D1's migrations that a Postgres database doesn't have yet, given the names of the ones it has, each
 * as statements to run in one transaction. New tables, columns and indexes come out the same as
 * postgresSchema makes them, but without its foreign keys: add the ones that are missing afterwards.
 * What isn't covered, such as renaming a table, throws: then write the migration for Postgres too, in
 * migrations-postgres under the same name.
 */
export function postgresMigrations(applied: string[], names = migrationNames()) {
  const { db, tables, createTable, columnLine } = migratedDatabase(
    names.filter((name) => applied.includes(name)),
  );
  return names
    .filter((name) => !applied.includes(name))
    .map((name) => {
      const file = new URL(name, byHand);
      let statements: string[];
      if (existsSync(file)) {
        db.exec(readMigration(name));
        statements = split(readFileSync(file, "utf8"));
      } else statements = split(readMigration(name)).map((sql) => translate(name, sql));
      return {
        name,
        statements: statements.map((sql): Statement => ({
          kind: /^(?:insert|update|delete)\b/i.test(sql) ? "rows" : "schema",
          sql,
        })),
      };
    });

  function translate(migration: string, sql: string) {
    db.exec(sql);
    const created = CREATE_TABLE.exec(sql)?.[1];
    if (created) return createTable(tables().find((table) => table.name === created)!);
    const [, table, column] = ADD_COLUMN.exec(sql) ?? [];
    if (table && column) return `alter table "${table}" add column ${columnLine(table, column)}`;
    if (SAME_IN_POSTGRES.test(sql)) return toPostgresSql(sql);
    throw new Error(`Write ${migration} for Postgres too, in migrations-postgres: ${sql}`);
  }
}

const NAME = '[`"]?(\\w+)[`"]?';
const CREATE_TABLE = new RegExp(`^create table (?:if not exists )?${NAME}\\s*\\(`, "i");
// SQLite doesn't list a column's check, so one with a check is written by hand.
const ADD_COLUMN = new RegExp(
  `^alter table ${NAME} add (?:column )?${NAME}(?!.*\\bcheck\\b)`,
  "is",
);
const SAME_IN_POSTGRES =
  /^(?:create (?:unique )?index|drop index|drop table|alter table \S+ drop column|insert into|update|delete from)\b/i;

// Up to a semicolon that isn't in a string, a name or a comment.
const STATEMENT = /(?:'(?:[^']|'')*'|"[^"]*"|`[^`]*`|--[^\n]*|[^;])+/g;

const split = (sql: string) =>
  (sql.match(STATEMENT) ?? [])
    .map((statement) => statement.replace(/^(?:\s+|--[^\n]*)+/, "").trim())
    .filter(Boolean);
