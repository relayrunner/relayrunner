// Who a user is on GitHub, for the operator tools (find_user, list_feedback). The account id comes
// from their GitHub sign-in; the login is looked up with the calling operator's own GitHub token,
// since we don't keep it and it can change.

import { and, eq, inArray } from "drizzle-orm";

import { type Db, schema } from "../db/index.ts";
import { getJsonOrNull } from "../github/github-api.ts";

export type GitHubUser = { id: number; login: string | null };

const LOGIN_TTL_MS = 60 * 60_000;
const logins = new Map<number, { login: string | null; at: number }>();

/** Each user's GitHub account by user id. Users without a GitHub sign-in are left out. */
export async function githubUsers(
  db: Db,
  userIds: readonly string[],
  token: string | null,
  now = Date.now(),
): Promise<Map<string, GitHubUser>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const accounts = await db
    .select({ userId: schema.account.userId, accountId: schema.account.accountId })
    .from(schema.account)
    .where(and(inArray(schema.account.userId, ids), eq(schema.account.providerId, "github")));
  const entries = await Promise.all(
    accounts.map(async ({ userId, accountId }) => {
      const id = Number(accountId);
      return [userId, { id, login: await loginOf(id, token, now) }] as const;
    }),
  );
  return new Map(entries);
}

// Null when there's no token, the account is gone, or GitHub can't answer: the id still says who.
async function loginOf(id: number, token: string | null, now: number) {
  const kept = logins.get(id);
  if (kept && now - kept.at < LOGIN_TTL_MS) return kept.login;
  if (!token) return null;
  try {
    const user = await getJsonOrNull<{ login: string }>(token, `/user/${id}`);
    const login = user?.login ?? null;
    logins.set(id, { login, at: now });
    return login;
  } catch {
    return null;
  }
}
