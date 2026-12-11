/**
 * Test accounts that aren't operators, left out of operator pings, digests and feedback review
 * like operators are: by GitHub user id (OPERATOR_PINGS_IGNORE_GITHUB_IDS).
 */
import { and, eq, inArray } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";

/** GitHub user ids from a comma-separated list, ignoring anything that isn't one. */
export function parseGithubIds(value: string | undefined): number[] {
  return (value ?? "")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((id) => Number.isInteger(id) && id > 0);
}

/** The test accounts' users, by their GitHub user ids. */
export async function testUserIds(db: Db, githubIds: number[]) {
  if (githubIds.length === 0) return new Set<string>();
  const accounts = await db
    .select({ userId: schema.account.userId })
    .from(schema.account)
    .where(
      and(
        eq(schema.account.providerId, "github"),
        inArray(schema.account.accountId, githubIds.map(String)),
      ),
    );
  return new Set(accounts.map((row) => row.userId));
}
