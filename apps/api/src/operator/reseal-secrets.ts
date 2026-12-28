/**
 * Moves stored secrets onto the current keys (docs/secret-keys.md), for the operator
 * `reseal_secrets` action: values sealed with an older PROVIDER_TOKEN_KEY version are sealed again
 * with the newest, and GitHub user tokens still in plain text from before they were encrypted get
 * encrypted. Each pass handles at most BATCH rows per column, so a big backlog takes a few runs.
 */
import { CHAT_PURPOSE } from "../alerts/chat-channels.ts";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { isSealedGitHubToken, sealGitHubToken } from "../github/user-tokens.ts";
import { MODAL_PURPOSE } from "../providers/connections/modal-connection.ts";
import {
  openToken,
  requireKeyVersion,
  sealToken,
} from "../providers/connections/provider-tokens.ts";
import { CREDENTIALS_PURPOSE } from "../telemetry/bucket.ts";
import { HEADERS_PURPOSE, LOG_HEADERS_PURPOSE } from "../telemetry/otlp.ts";

const BATCH = 200;

/**
 * Every column that holds a sealToken value. `purpose` is the SQL for the additional data it was
 * sealed with (src/providers/connections/provider-tokens.ts), next to its workspace_id. A new
 * sealed column belongs here, or rotation leaves it on the old key.
 */
const SEALED_COLUMNS = [
  { table: "provider_connection", column: "token", purpose: "provider" },
  { table: "telemetry_export", column: "headers", purpose: `'${HEADERS_PURPOSE}'` },
  { table: "telemetry_export", column: "log_headers", purpose: `'${LOG_HEADERS_PURPOSE}'` },
  { table: "log_bucket", column: "credentials", purpose: `'${CREDENTIALS_PURPOSE}'` },
  { table: "chat_channel", column: "target", purpose: `'${CHAT_PURPOSE}'` },
  { table: "modal_connection", column: "token_secret", purpose: `'${MODAL_PURPOSE}'` },
] as const;

/** Rows of a sealed column that aren't on key `version` (never empty ones); bind `v<version>.%`. */
const staleWhere = (column: string) => `${column} not like ?`;

/**
 * GitHub accounts with a token still in plain text. GitHub's tokens always have an underscore,
 * which an encrypted one (hex, or Better Auth's $ba$ envelope) never does.
 */
const PLAIN_GITHUB = `provider_id = 'github' and (access_token like '%\\_%' escape '\\' or refresh_token like '%\\_%' escape '\\')`;

export type ResealCounts = { sealed: Record<string, number>; githubTokens: number };

/** How many values still need moving: per sealed column, and GitHub accounts with plain tokens. */
export async function resealBacklog(env: Env): Promise<ResealCounts> {
  const current = `v${requireKeyVersion(env)}.%`;
  const d1 = createDb(env.DB).$client;
  const counts = await d1.batch<{ n: number }>([
    ...SEALED_COLUMNS.map(({ table, column }) =>
      d1.prepare(`select count(*) as n from ${table} where ${staleWhere(column)}`).bind(current),
    ),
    d1.prepare(`select count(*) as n from account where ${PLAIN_GITHUB}`),
  ]);
  const n = (index: number) => counts[index]?.results[0]?.n ?? 0;
  return {
    sealed: Object.fromEntries(
      SEALED_COLUMNS.map(({ table, column }, index) => [`${table}.${column}`, n(index)]),
    ),
    githubTokens: n(SEALED_COLUMNS.length),
  };
}

/**
 * One pass: up to BATCH rows per column. Each write only lands if the row still holds the value
 * that was read, so a token saved or renewed meanwhile is left as it is (it's already current).
 */
export async function resealSecrets(env: Env): Promise<ResealCounts> {
  const current = `v${requireKeyVersion(env)}.%`;
  const d1 = createDb(env.DB).$client;
  const [github, ...columns] = await d1.batch<Record<string, string | number | null>>([
    d1.prepare(
      `select id, access_token as "accessToken", refresh_token as "refreshToken" from account where ${PLAIN_GITHUB} limit ${BATCH}`,
    ),
    ...SEALED_COLUMNS.map(({ table, column, purpose }) =>
      d1
        .prepare(
          `select workspace_id as "workspaceId", ${purpose} as purpose, ${column} as value from ${table} where ${staleWhere(column)} limit ${BATCH}`,
        )
        .bind(current),
    ),
  ]);

  const sealed: Record<string, number> = {};
  const updates: D1PreparedStatement[] = [];
  await Promise.all(
    SEALED_COLUMNS.map(async ({ table, column, purpose }, index) => {
      const rows = columns[index]!.results as {
        workspaceId: string;
        purpose: string;
        value: string;
      }[];
      for (const row of rows) {
        const plain = await openToken(env, row.workspaceId, row.purpose, row.value);
        const next = await sealToken(env, row.workspaceId, row.purpose, plain);
        updates.push(
          d1
            .prepare(
              `update ${table} set ${column} = ? where workspace_id = ? and ${purpose} = ? and ${column} = ?`,
            )
            .bind(next, row.workspaceId, row.purpose, row.value),
        );
      }
      sealed[`${table}.${column}`] = rows.length;
    }),
  );

  const secret = env.BETTER_AUTH_SECRET;
  const seal = async (token: string | null) =>
    token && !isSealedGitHubToken(token) ? sealGitHubToken(secret, token) : token;
  const accounts = github!.results as {
    id: string;
    accessToken: string | null;
    refreshToken: string | null;
  }[];
  for (const row of accounts)
    updates.push(
      d1
        .prepare(
          "update account set access_token = ?, refresh_token = ? where id = ? and access_token is not distinct from ? and refresh_token is not distinct from ?",
        )
        .bind(
          await seal(row.accessToken),
          await seal(row.refreshToken),
          row.id,
          row.accessToken,
          row.refreshToken,
        ),
    );

  if (updates.length) await d1.batch(updates);
  return { sealed, githubTokens: accounts.length };
}

const list = new Intl.ListFormat("en", { type: "conjunction" });

/** "3 provider_connection.token and 12 GitHub accounts' tokens", or "nothing". */
export function backlogText(counts: ResealCounts) {
  const parts = Object.entries(counts.sealed)
    .filter(([, n]) => n > 0)
    .map(([column, n]) => `${n} ${column}`);
  if (counts.githubTokens) parts.push(`${counts.githubTokens} GitHub accounts' tokens`);
  return parts.length ? list.format(parts) : "nothing";
}
