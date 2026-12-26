import { sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

/** A list for `inArray`, as one JSON parameter: D1 allows 100 per statement. */
export const valuesOf = (list: string[]) =>
  sql`(select value from json_each(${JSON.stringify(list)}))`;

/** The numbers in a JSON list, as rows with a `value`: Postgres reads them out as text. */
export const numbersIn = (json: string | SQL | SQLiteColumn) =>
  sql`(select cast(value as bigint) as value from json_each(${json}))`;

// Both databases take these names: SQLite's `integer` is only 32 bits in Postgres.
const CASTS: Record<string, string> = { integer: "bigint", real: "double precision" };

/**
 * `value`, SQL for something read out of JSON, as `column` holds it. Postgres reads everything out of
 * JSON as text and won't compare or save it as a number, so it's cast. SQLite needs no cast, and
 * takes this one.
 */
export function jsonColumn(value: string, column: SQLiteColumn) {
  const type = column.dataType === "boolean" ? "boolean" : CASTS[column.getSQLType()];
  return type ? `cast(${value} as ${type})` : value;
}
