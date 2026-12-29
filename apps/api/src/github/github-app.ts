// Talking to GitHub as the RelayRunner App: App JWTs, installation tokens, the App's installations
// and the token's rate limits. Signed-in-user calls live in github.ts; the request core in
// github-api.ts.

import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { githubIdOf } from "./installation-ids.ts";
import {
  deleteIfPresent,
  getJson,
  getJsonOrNull,
  GitHubRateLimitError,
  listAll,
  sendJson,
} from "./github-api.ts";

/**
 * Import the App's private key for RS256. Accepts PKCS#8 (`BEGIN PRIVATE KEY`) or GitHub's own
 * PKCS#1 download (`BEGIN RSA PRIVATE KEY`), with or without its line breaks, since a key pasted
 * into the Secrets Store dashboard can come through either way.
 */
export async function importAppPrivateKey(pem: string): Promise<CryptoKey> {
  const pkcs1 = /BEGIN RSA PRIVATE KEY/.test(pem);
  const body = pem.replace(/-----(BEGIN|END)[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (character) => character.charCodeAt(0));
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs1 ? pkcs1ToPkcs8(der) : der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

// PrivateKeyInfo ::= SEQUENCE { version 0, AlgorithmIdentifier rsaEncryption, OCTET STRING pkcs1 }
function pkcs1ToPkcs8(pkcs1: Uint8Array) {
  const version = [0x02, 0x01, 0x00];
  const rsaEncryption = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ];
  const key = der(0x04, pkcs1);
  return der(0x30, new Uint8Array([...version, ...rsaEncryption, ...key]));
}

function der(tag: number, content: Uint8Array) {
  const length =
    content.length < 0x80
      ? [content.length]
      : (() => {
          const bytes: number[] = [];
          for (let n = content.length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
          return [0x80 | bytes.length, ...bytes];
        })();
  return new Uint8Array([tag, ...length, ...content]);
}

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const jsonBase64Url = (value: unknown) =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));

/** A short-lived JWT that authenticates as the App itself. */
export async function appJwt(appId: string, key: CryptoKey, now = Date.now()) {
  // Backdated a minute for clock drift; GitHub caps the lifetime at 10 minutes.
  const issuedAt = Math.floor(now / 1000) - 60;
  const unsigned = `${jsonBase64Url({ alg: "RS256", typ: "JWT" })}.${jsonBase64Url({ iat: issuedAt, exp: issuedAt + 540, iss: appId })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

async function mintInstallationToken(jwt: string, githubId: number) {
  const body = await sendJson<{ token: string; expires_at?: string }>(
    jwt,
    "POST",
    `/app/installations/${githubId}/access_tokens`,
  );
  // GitHub's tokens last an hour; assume that if it doesn't say.
  const expiresAt = body.expires_at ? Date.parse(body.expires_at) : Date.now() + 60 * 60_000;
  return { token: body.token, expiresAt, githubId };
}

type AppCredentials = { GITHUB_APP_ID: string; GITHUB_APP_PRIVATE_KEY: { get(): Promise<string> } };

/**
 * An App's credentials, and for the main App the database that knows GitHub's id for each of our
 * installations (./installation-ids.ts). Null for our other Apps, whose ids are always GitHub's.
 */
export type InstallationCredentials = AppCredentials & { DB: Env["DB"] | null };

export async function mainAppJwt(env: AppCredentials) {
  const key = await importAppPrivateKey(await env.GITHUB_APP_PRIVATE_KEY.get());
  return appJwt(env.GITHUB_APP_ID, key);
}

/**
 * An installation token, when it expires (epoch ms), GitHub's id of its installation, and when that
 * was last checked to still be the installation's.
 */
export type InstallationToken = {
  token: string;
  expiresAt: number;
  githubId: number;
  checkedAt: number;
};

/** An installation token from the App's id and private key, as the Durable Objects hold them. */
export async function appInstallationToken(
  env: InstallationCredentials,
  installationId: number,
  now = Date.now(),
) {
  return (await installationTokenWithExpiry(env, installationId, now)).token;
}

/**
 * {@link appInstallationToken} with the token's expiry, so a caller that got it from another
 * object (the workspace's Router, src/github/workspace-token.ts) can keep it too.
 */
export async function installationTokenWithExpiry(
  env: InstallationCredentials,
  installationId: number,
  now = Date.now(),
): Promise<InstallationToken> {
  const cached = cachedInstallationToken(installationId, now);
  if (cached) return cached;
  // Callers that miss together share one check and mint.
  let reading = readingTokens.get(installationId);
  if (!reading) {
    reading = checkOrMintToken(env, installationId, now).finally(() =>
      readingTokens.delete(installationId),
    );
    readingTokens.set(installationId, reading);
  }
  return await reading;
}

async function checkOrMintToken(
  env: InstallationCredentials,
  installationId: number,
  now: number,
): Promise<InstallationToken> {
  let githubId = installationId;
  let held = installationTokens.get(installationId);
  try {
    if (env.DB) githubId = await githubIdOf(createDb(env.DB), installationId);
    // The App was installed again since, which ended the old installation's tokens.
    if (held && held.githubId !== githubId) held = undefined;
  } catch (error) {
    log.warn("github.installation_id_unread", "GitHub's id of an installation not read", {
      installationId,
      error,
    });
    githubId = held?.githubId ?? installationId;
  }
  if (held && held.expiresAt - now > TOKEN_REUSE_MARGIN_MS)
    return keepInstallationToken(installationId, { ...held, checkedAt: now });
  // A mint that can't be had (limited, or GitHub having a bad minute) needn't fail the caller while
  // the last token still has time on it.
  const lastUse = held && held.expiresAt - now > TOKEN_LAST_USE_MARGIN_MS ? held : undefined;
  // GitHub turned a mint down for the App's token limit a moment ago: asking again only extends
  // the block.
  if (now < mintsBlockedUntil) {
    if (lastUse) return lastUse;
    throw new GitHubRateLimitError(
      "GitHub is refusing new installation tokens for now",
      undefined,
      Math.ceil((mintsBlockedUntil - now) / 1000),
    );
  }
  try {
    const minted = await mintInstallationToken(await mainAppJwt(env), githubId);
    log.info("github.installation_token_minted", "minted a GitHub installation token", {
      installationId,
    });
    return keepInstallationToken(installationId, { ...minted, checkedAt: now });
  } catch (error) {
    if (error instanceof GitHubRateLimitError) {
      const waitSeconds = error.retryAfter ?? DEFAULT_MINT_BACKOFF_S;
      mintsBlockedUntil = Math.max(mintsBlockedUntil, now + waitSeconds * 1000);
      log.warn("github.installation_token_limited", "GitHub refused an installation token", {
        installationId,
        retryAfterSeconds: waitSeconds,
      });
    }
    if (lastUse) return lastUse;
    throw error;
  }
}

/**
 * The installation's token in this isolate's memory, if it's good for 5 more minutes and was checked
 * against the installation's id within the last one.
 */
export function cachedInstallationToken(installationId: number, now = Date.now()) {
  const cached = installationTokens.get(installationId);
  return cached &&
    now - cached.checkedAt < TOKEN_CHECK_S * 1000 &&
    cached.expiresAt - now > TOKEN_REUSE_MARGIN_MS
    ? cached
    : undefined;
}

/**
 * Keep a token just checked, or got from the workspace's Router, for this isolate's callers too. Of
 * two for the same installation on GitHub, the one that lasts longer.
 */
export function keepInstallationToken(installationId: number, token: InstallationToken) {
  const held = installationTokens.get(installationId);
  const kept =
    held && held.githubId === token.githubId && held.expiresAt > token.expiresAt
      ? { ...held, checkedAt: token.checkedAt }
      : token;
  installationTokens.set(installationId, kept);
  return kept;
}

// Installation tokens by installation id, kept for the isolate's life so a page load or pick
// doesn't read the private key, sign a JWT and mint a token each time (each mint is a GitHub
// round trip, and the App can mint only 2,000 an hour across every installation). Reused until 5
// minutes before expiry. A pick's own object starts cold, so picks share their workspace Router's
// copy (src/github/workspace-token.ts).
const installationTokens = new Map<number, InstallationToken>();

const readingTokens = new Map<number, Promise<InstallationToken>>();

const TOKEN_REUSE_MARGIN_MS = 5 * 60_000;
/**
 * How long a token is reused before checking that the App wasn't installed again since, which ends
 * the tokens of the installation before.
 */
export const TOKEN_CHECK_S = 60;
// When a fresh token can't be had, the old one is still used down to its last minute.
const TOKEN_LAST_USE_MARGIN_MS = 60_000;

// The token limit is the App's, not an installation's, so one refusal holds back every mint in
// this isolate until GitHub's `retry-after`, else a minute.
let mintsBlockedUntil = 0;
const DEFAULT_MINT_BACKOFF_S = 60;

/** Forget cached installation tokens. For tests. */
export function clearInstallationTokens() {
  installationTokens.clear();
  readingTokens.clear();
  mintsBlockedUntil = 0;
}

/** The App's installation on a repo, or null when the App isn't installed there. */
export async function repoInstallationId(jwt: string, repo: string): Promise<number | null> {
  return (await getJsonOrNull<{ id: number }>(jwt, `/repos/${repo}/installation`))?.id ?? null;
}

/**
 * The slugs of every GitHub App installed on an org, ours included. Needs the org Administration
 * read permission, which the App asks for (#335).
 */
export async function orgAppSlugs(token: string, org: string) {
  // GitHub can list an installation as null (seen Dec 2026 for one org); skip those.
  const installations = await listAll<{ app_slug?: string } | null>(
    token,
    `/orgs/${encodeURIComponent(org)}/installations`,
    "installations",
  );
  return installations.flatMap((installation) =>
    installation?.app_slug ? [installation.app_slug] : [],
  );
}

/** An installation as GET /app/installations lists it. */
export interface AppInstallation {
  id: number;
  // An enterprise account has a `slug` and `name` where others have a `login`.
  account: { id: number; login?: string; slug?: string; type?: string } | null;
  // "Organization", "User" or "Enterprise".
  target_type?: string;
  repository_selection?: "all" | "selected";
  suspended_at: string | null;
  permissions?: Record<string, string>;
}

export async function listAppInstallations(jwt: string) {
  return listAll<AppInstallation>(jwt, "/app/installations", undefined, {
    cache: false,
    max: Infinity,
  });
}

/** One installation of the App, from its JWT. Null when GitHub has no such installation. */
export async function getAppInstallation(jwt: string, githubId: number) {
  return getJsonOrNull<AppInstallation>(jwt, `/app/installations/${githubId}`);
}

/** Uninstall the App from an account, as the App. Already gone (404) counts as done. */
export async function deleteInstallation(env: AppCredentials, githubId: number) {
  await deleteIfPresent(await mainAppJwt(env), `/app/installations/${githubId}`);
}

/** One rate limit bucket from GET /rate_limit. `reset` is when the window starts over. */
export interface RateLimitBucket {
  limit: number;
  used: number;
  remaining: number;
  reset: Date;
}

/** The buckets the dashboard shows. A bucket GitHub didn't send is null. */
export interface RateLimits {
  core: RateLimitBucket | null;
  graphql: RateLimitBucket | null;
  actionsRunnerRegistration: RateLimitBucket | null;
}

type RawBucket = { limit: number; used: number; remaining: number; reset: number };

/**
 * The token's primary rate limits. GET /rate_limit doesn't count against them. GitHub doesn't
 * report secondary limits anywhere.
 */
export async function rateLimits(token: string): Promise<RateLimits> {
  const { resources = {} } = await getJson<{
    resources?: Record<string, RawBucket | undefined>;
  }>(token, "/rate_limit");
  const bucket = (raw: RawBucket | undefined): RateLimitBucket | null =>
    raw
      ? {
          limit: raw.limit,
          used: raw.used,
          remaining: raw.remaining,
          reset: new Date(raw.reset * 1000),
        }
      : null;
  return {
    core: bucket(resources.core),
    graphql: bucket(resources.graphql),
    actionsRunnerRegistration: bucket(resources.actions_runner_registration),
  };
}
