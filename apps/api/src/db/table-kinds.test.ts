import { getTableName, is } from "drizzle-orm";
import { SQLiteTable, getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, test } from "vitest";
import * as schema from "./schema.ts";
import { CLEAR_ON_COPY, OPERATOR_TABLES, TABLE_KINDS } from "./table-kinds.ts";

const tables = Object.values(schema).filter((value) => is(value, SQLiteTable)) as SQLiteTable[];
const names = tables.map((table) => getTableName(table)).sort();

describe("TABLE_KINDS", () => {
  test("lists every table in schema.ts, and no others", () => {
    // A new table needs a line in table-kinds.ts: is it operator config staging should copy?
    expect(Object.keys(TABLE_KINDS).sort()).toEqual(names);
  });

  test("operator tables only point at users through columns cleared on copy", () => {
    // A copied row can't keep a foreign key to a production row staging doesn't have.
    for (const name of OPERATOR_TABLES) {
      const table = tables.find((t) => getTableName(t) === name)!;
      const kept = getTableConfig(table)
        .foreignKeys.flatMap((fk) => fk.reference().columns.map((column) => column.name))
        .filter((column) => !CLEAR_ON_COPY[name]?.includes(column));
      expect(kept, name).toEqual([]);
    }
  });
});
