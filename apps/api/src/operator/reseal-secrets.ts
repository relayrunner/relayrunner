/**
 * Moves stored secrets onto the current keys (docs/secret-keys.md), for the operator
 * `reseal_secrets` action: values sealed with an older PROVIDER_TOKEN_KEY version are sealed again
 * with the newest, and GitHub user tokens still in plain text from before they were encrypted get
 * encrypted. Each pass handles at most BATCH rows per column, so a big backlog takes a few runs.
 */
import type { Env } from "../env.ts";
import { isSealedGitHubToken, sealGitHubToken } from "../github/user-tokens.ts";
import {
  currentKeyVersion,
  resealToken,
  TokenKeyError,
} from "../providers/connections/provider-tokens.ts";
import { CREDENTIALS_PURPOSE } from "../telemetry/bucket.ts";
import { HEADERS_PURPOSE } from "../telemetry/otlp.ts";

const BATCH = 200;

/**
 * Every column that holds a sealToken value. `purpose` is the SQL for the additional data it was
 * sealed with (src/providers/connections/provider-tokens.ts), next to its workspace_id. A new
 * sealed column belongs here, or rotation leaves it on the old key.
 */
export const SEALED_COLUMNS = [
  { table: "provider_connection", column: "token", purpose: "provider" },
  { table: "telemetry_export", column: "headers", purpose: `'${HEADERS_PURPOSE}'` },
  { table: "log_bucket", column: "credentials", purpose: `'${CREDENTIALS_PURPOSE}'` },
  { table: "modal_connection", column: "token_secret", purpose: "'modal'" },
] as const;

/** GitHub user tokens that aren't encrypted yet: GitHub's tokens always have an underscore. */
const PLAIN_GITHUB = (column: string) =>
  `${column} is not null and ${column} like '%\\_%' escape '\\'`;

export type ResealCounts = { sealed: Record<string, number>; githubTokens: number };

/** How many values still need moving: per sealed column, and GitHub accounts with plain tokens. */
export async function resealBacklog(env: Env): Promise<ResealCounts> {
  const version = currentKeyVersion(env);
  if (!version) throw new TokenKeyError("PROVIDER_TOKEN_KEY isn't bound");
  const sealed: Record<string, number> = {};
  for (const { table, column } of SEALED_COLUMNS) {
    const row = await env.DB.prepare(
      `select count(*) as n from ${table} where ${column} not like ?`,
    )
      .bind(`v${version}.%`)
      .first<{ n: number }>();
    sealed[`${table}.${column}`] = row?.n ?? 0;
  }
  const github = await env.DB.prepare(
    `select count(*) as n from account where provider_id = 'github' and (${PLAIN_GITHUB("access_token")} or ${PLAIN_GITHUB("refresh_token")})`,
  ).first<{ n: number }>();
  return { sealed, githubTokens: github?.n ?? 0 };
}

/**
 * One pass: up to BATCH rows per column. Each write only lands if the row still holds the value
 * that was read, so a token saved or renewed meanwhile is left as it is (it's already current).
 */
export async function resealSecrets(env: Env): Promise<ResealCounts> {
  const version = currentKeyVersion(env);
  if (!version) throw new TokenKeyError("PROVIDER_TOKEN_KEY isn't bound");
  const sealed: Record<string, number> = {};
  for (const { table, column, purpose } of SEALED_COLUMNS) {
    const { results } = await env.DB.prepare(
      `select rowid as id, workspace_id as workspaceId, ${purpose} as purpose, ${column} as value from ${table} where ${column} not like ? limit ${BATCH}`,
    )
      .bind(`v${version}.%`)
      .all<{ id: number; workspaceId: string; purpose: string; value: string }>();
    const updates = [];
    for (const row of results) {
      const next = await resealToken(env, row.workspaceId, row.purpose, row.value);
      if (next)
        updates.push(
          env.DB.prepare(
            `update ${table} set ${column} = ? where rowid = ? and ${column} = ?`,
          ).bind(next, row.id, row.value),
        );
    }
    if (updates.length) await env.DB.batch(updates);
    sealed[`${table}.${column}`] = updates.length;
  }

  const { results } = await env.DB.prepare(
    `select id, access_token as accessToken, refresh_token as refreshToken from account where provider_id = 'github' and (${PLAIN_GITHUB("access_token")} or ${PLAIN_GITHUB("refresh_token")}) limit ${BATCH}`,
  ).all<{ id: string; accessToken: string | null; refreshToken: string | null }>();
  const secret = env.BETTER_AUTH_SECRET;
  const seal = async (token: string | null) =>
    token && !isSealedGitHubToken(token) ? sealGitHubToken(secret, token) : token;
  const updates = [];
  for (const row of results) {
    updates.push(
      env.DB.prepare(
        "update account set access_token = ?, refresh_token = ? where id = ? and access_token is ? and refresh_token is ?",
      ).bind(
        await seal(row.accessToken),
        await seal(row.refreshToken),
        row.id,
        row.accessToken,
        row.refreshToken,
      ),
    );
  }
  if (updates.length) await env.DB.batch(updates);
  return { sealed, githubTokens: updates.length };
}

/** "3 provider_connection.token, 1 log_bucket.credentials and 12 GitHub accounts", or "nothing". */
export function backlogText(counts: ResealCounts) {
  const parts = Object.entries(counts.sealed)
    .filter(([, n]) => n > 0)
    .map(([column, n]) => `${n} ${column}`);
  if (counts.githubTokens) parts.push(`${counts.githubTokens} GitHub accounts' tokens`);
  if (!parts.length) return "nothing";
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}
