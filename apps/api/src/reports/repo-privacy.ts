import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";

const repo = schema.githubRepository;

/**
 * Whether each repository is private, by id, which can repeat. Unknown repos are left out (priced as
 * private).
 */
export async function repoPrivacy(db: Db, ids: number[]) {
  if (!ids.length) return new Map<number, boolean>();
  const wanted = JSON.stringify([...new Set(ids)]);
  // `cross join` starts from the list, so each repo is a lookup by key.
  const rows = await db.all<{ id: number; private: number }>(sql`
    select ${repo.id} as id, ${repo.private} as private from json_each(${wanted}) as wanted
      cross join ${repo} where ${repo.id} = cast(wanted.value as bigint)`);
  return new Map(rows.map((row) => [row.id, Boolean(row.private)]));
}
