import { sql } from "drizzle-orm";

/** A list for `inArray`, as one JSON parameter: D1 allows 100 per statement. */
export const valuesOf = (list: string[]) =>
  sql`(select value from json_each(${JSON.stringify(list)}))`;
