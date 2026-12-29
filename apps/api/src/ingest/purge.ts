// Batched deletes, for the retention crons and for uninstalls.
import { and, lt, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Db } from "../db/index.ts";

// Rows deleted per statement, so none runs long.
const BATCH = 5_000;

async function deleteBatch(db: Db, target: SQLiteTable, where?: SQL, order?: SQLiteColumn[]) {
  const ordered = order && sql`order by ${sql.join(order, sql`, `)}`;
  const { meta } = await db.run(sql`
    delete from ${target} where rowid in (
      select rowid from ${target} where ${where} ${ordered} limit ${BATCH})`);
  return meta.changes ?? 0;
}

/**
 * Deletes all of a table's rows that match, a batch at a time. `order` is what follows the matched
 * column in an index: without it Postgres may read the whole table for each batch. After a batch
 * that ends past `until`, it stops and returns false.
 */
export async function deleteInBatches(
  db: Db,
  target: SQLiteTable,
  where: SQL,
  order: SQLiteColumn[],
  until = Infinity,
): Promise<boolean> {
  while ((await deleteBatch(db, target, where, order)) >= BATCH)
    if (Date.now() >= until) return false;
  return true;
}

/**
 * Deletes a table's rows whose `column` is before `cutoff` (and that match `where`), BATCH
 * at a time and at most 10 batches a call. Returns how many rows went.
 */
export async function purgeBefore(
  db: Db,
  target: SQLiteTable,
  column: SQLiteColumn,
  cutoff: Date | number,
  where?: SQL,
): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < 10; i += 1) {
    const changes = await deleteBatch(db, target, and(lt(column, cutoff), where));
    deleted += changes;
    if (changes < BATCH) break;
  }
  return deleted;
}
