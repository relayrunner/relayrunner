/**
 * GitHub user tokens: the ones a person's RelayRunner sign-in holds, which act as them (their
 * personal account's billing, their installations and memberships).
 *
 * They last 8 hours. Better Auth renews one through its refresh token when it runs out, but GitHub's
 * token endpoint answers a refused renewal (a revoked authorization, a refresh token already used)
 * with HTTP 200 and an `error` in the body, and Better Auth only checks the status: it saves nothing
 * and hands back the old, expired token, which GitHub then answers with 401 "Bad credentials".
 * `refreshGitHubToken` makes the same request and throws when the body is an error, so
 * getAccessToken fails the way it means to (userGitHubToken reads that as "no token") and the log
 * says why GitHub refused.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq } from "drizzle-orm";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { getOAuth2Tokens, refreshAccessTokenRequest, type OAuth2Tokens } from "better-auth/oauth2";
import { type Db, schema } from "../db/index.ts";
import { isRetryable } from "../db/errors.ts";
import { log } from "../log.ts";

const TOKEN_ENDPOINT = "https://github.com/login/oauth/access_token";

/**
 * The tokens are encrypted in D1 (Better Auth's encryptOAuthTokens, keyed by BETTER_AUTH_SECRET),
 * so a copy of the database can't act as anyone. Rows from before that are still plain text until
 * the next renewal or the operator reseal_secrets action; both functions read either.
 */
export const sealGitHubToken = (secret: string, token: string) =>
  symmetricEncrypt({ key: secret, data: token });

export async function openGitHubToken(secret: string, stored: string) {
  return isSealedGitHubToken(stored) ? symmetricDecrypt({ key: secret, data: stored }) : stored;
}

/** Better Auth's own test (isLikelyEncrypted): GitHub's tokens have an underscore, so never pass. */
export const isSealedGitHubToken = (stored: string) =>
  stored.startsWith("$ba$") || (stored.length % 2 === 0 && /^[0-9a-f]+$/i.test(stored));

/** The account whose tokens are being renewed, so saveRenewedTokens knows which row to write. */
const renewing = new AsyncLocalStorage<{ accountId: string; onUnavailable?: () => void }>();

/**
 * Run Better Auth's getAccessToken for `accountId`, so a renewal saves to that row first.
 * `onUnavailable` hears that GitHub couldn't answer it: Better Auth drops the error it's thrown.
 */
export const renewingAccount = <T>(
  accountId: string,
  run: () => Promise<T>,
  onUnavailable?: () => void,
) => renewing.run({ accountId, onUnavailable }, run);

/** GitHub refused to renew a user token. `reason` is GitHub's `error`, e.g. bad_refresh_token. */
export class GitHubRefreshError extends Error {
  constructor(readonly reason: string) {
    super(`GitHub refused the token refresh: ${reason}`);
    this.name = "GitHubRefreshError";
  }
}

/**
 * The GitHub provider's `refreshAccessToken` for Better Auth (src/auth/auth.ts). With `db`, it
 * saves the new tokens itself before handing them back (saveRenewedTokens).
 */
export function refreshGitHubToken(
  options: { clientId: string; clientSecret: string; db?: Db; secret?: string },
  // Looked up on each call. `= fetch` would be read once, when the auth instance is built, and miss
  // a global a test stubs later.
  fetcher: typeof fetch = (input, init) => fetch(input, init),
) {
  return async (refreshToken: string): Promise<OAuth2Tokens> => {
    const { body, headers } = await refreshAccessTokenRequest({
      refreshToken,
      options,
      tokenEndpoint: TOKEN_ENDPOINT,
    });
    const response = await fetcher(TOKEN_ENDPOINT, {
      method: "POST",
      body,
      headers,
      redirect: "manual",
    }).catch((error: unknown) => {
      renewing.getStore()?.onUnavailable?.();
      throw error;
    });
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok || !data || typeof data.error === "string" || !data.access_token) {
      const reason = typeof data?.error === "string" ? data.error : `http_${response.status}`;
      // A person's sign-in that has to be redone, not a fault: warn, so it doesn't open an Issue.
      log.warn("github.token_refresh_refused", "GitHub refused a user token refresh", {
        reason,
        status: response.status,
      });
      // Only these say GitHub is down or busy. An `error` in the body is a refusal at any status.
      if (
        reason === `http_${response.status}` &&
        (response.status === 429 || response.status >= 500)
      )
        renewing.getStore()?.onUnavailable?.();
      throw new GitHubRefreshError(reason);
    }
    const tokens = getOAuth2Tokens(data);
    const accountId = renewing.getStore()?.accountId;
    if (options.db && options.secret && accountId)
      await saveRenewedTokens(options.db, options.secret, accountId, refreshToken, tokens);
    return tokens;
  };
}

const SAVE_RETRY_MS = [300, 1000, 3000];

/**
 * GitHub retires a refresh token the moment it hands out the next one, so renewed tokens that
 * never reach D1 leave the person signed out until they sign in again. Better Auth saves them
 * once, with no retry, after this returns; this saves them first and retries a transient D1
 * failure. It's safe to repeat: it only writes while the row still holds the old refresh token, so
 * a write D1 ran but reported as failed is left alone the second time. A save that still fails is
 * logged and left to Better Auth's own write.
 */
async function saveRenewedTokens(
  db: Db,
  secret: string,
  accountId: string,
  oldRefreshToken: string,
  tokens: OAuth2Tokens,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      const [row] = await db
        .select({ refreshToken: schema.account.refreshToken })
        .from(schema.account)
        .where(eq(schema.account.id, accountId))
        .limit(1);
      if (!row?.refreshToken) return;
      if ((await openGitHubToken(secret, row.refreshToken)) !== oldRefreshToken) return;
      await db
        .update(schema.account)
        .set({
          accessToken: tokens.accessToken && (await sealGitHubToken(secret, tokens.accessToken)),
          accessTokenExpiresAt: tokens.accessTokenExpiresAt,
          ...(tokens.refreshToken && {
            refreshToken: await sealGitHubToken(secret, tokens.refreshToken),
            refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
          }),
          updatedAt: new Date(),
        })
        .where(
          and(eq(schema.account.id, accountId), eq(schema.account.refreshToken, row.refreshToken)),
        );
      return;
    } catch (error) {
      const delay = SAVE_RETRY_MS[attempt];
      if (delay === undefined || !isRetryable(error)) {
        log.error("github.token_save_failed", "couldn't save renewed GitHub user tokens", {
          attempts: attempt + 1,
          error,
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Whether a token getAccessToken handed back has run out: it renews one within 5 seconds of
 * expiring, so a token still past its expiry means the renewal didn't happen. No expiry means
 * the token doesn't expire.
 */
export function isExpired(expiresAt: Date | string | null | undefined, now = Date.now()) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() <= now;
}

/**
 * Forget a person's GitHub tokens after they revoked the App's authorization: they no longer
 * work, and without them every read that needs them says "sign in again" at once instead of when
 * the access token next expires. Their RelayRunner sessions stay; signing in gets new tokens.
 */
export async function forgetGitHubTokens(db: Db, githubUserId: number) {
  const forgotten = await db
    .update(schema.account)
    .set({
      accessToken: null,
      refreshToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.account.providerId, "github"),
        eq(schema.account.accountId, String(githubUserId)),
      ),
    )
    .returning({ userId: schema.account.userId });
  return forgotten.length;
}
