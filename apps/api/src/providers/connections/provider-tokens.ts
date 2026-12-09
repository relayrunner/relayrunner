// Encryption for the secrets workspaces give us: provider tokens and OAuth grants, telemetry
// headers, log bucket credentials. AES-256-GCM with keys from the Secrets Store (32 random bytes,
// base64), so a copy of the database alone can't use them. Each ciphertext is bound to its
// workspace and purpose as additional data, so one row's secret can't be moved onto another, and
// starts with the version of the key that sealed it.
//
// Keys are a ring: KEY_BINDINGS[0] is version 1, the next is version 2, and so on. New values are
// sealed with the newest key that's bound; any bound key opens its own values. To rotate, see
// docs/secret-keys.md: bind the next key, deploy, run the operator `reseal_secrets` action until
// nothing is left on the old key, then unbind the old one.
//
// Create a key:
//   cf secrets-store secrets create eac3493b9fef4234a832f5f3fdcc8a41 \
//     --body "$(jq -n --arg v "$(openssl rand -base64 32)" '[{name: "PROVIDER_TOKEN_KEY", value: $v, scopes: ["workers"]}]')"
import { AppError } from "@relayrunner/errors";
import type { Env } from "../../env.ts";

/** The Secrets Store bindings of each key version, oldest first: index 0 is version 1. */
const KEY_BINDINGS = ["PROVIDER_TOKEN_KEY", "PROVIDER_TOKEN_KEY_V2"] as const;

export type TokenKeys = Partial<Pick<Env, (typeof KEY_BINDINGS)[number]>>;

/**
 * The key isn't configured, or isn't 32 bytes. Saving or reading a token can't work, so the API
 * answers TOKEN_STORAGE_UNAVAILABLE.
 */
export class TokenKeyError extends AppError {
  constructor(problem: string) {
    super("TOKEN_STORAGE_UNAVAILABLE", { cause: new Error(problem) });
  }
}

const keys = new WeakMap<object, Promise<CryptoKey>>();

/** The newest key version that's bound, or 0 when none is. */
export function currentKeyVersion(env: TokenKeys): number {
  for (let index = KEY_BINDINGS.length - 1; index >= 0; index--) {
    if (env[KEY_BINDINGS[index]!]) return index + 1;
  }
  return 0;
}

/** The key version a sealed value starts with, or 0 when it isn't one. */
export function sealedKeyVersion(sealed: string): number {
  const match = /^v(\d+)\./.exec(sealed);
  return match ? Number(match[1]) : 0;
}

function importKey(env: TokenKeys, version: number): Promise<CryptoKey> {
  const binding = KEY_BINDINGS[version - 1];
  const secret = binding && env[binding];
  if (!secret) {
    const name = binding ?? `key version ${version}`;
    return Promise.reject(new TokenKeyError(`${name} isn't bound`));
  }
  let key = keys.get(secret);
  if (!key) {
    key = secret.get().then(
      (base64) => {
        const raw = fromBase64(base64.trim());
        if (raw.byteLength !== 32) throw new TokenKeyError(`${binding} must be 32 bytes`);
        return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
      },
      (error: unknown) => {
        throw new TokenKeyError(`${binding}: ${String(error)}`);
      },
    );
    // A failed read is retried on the next call rather than cached.
    key.catch(() => keys.delete(secret));
    keys.set(secret, key);
  }
  return key;
}

const additionalData = (workspaceId: string, provider: string) =>
  new TextEncoder().encode(`${workspaceId}:${provider}`);

export async function sealToken(
  env: TokenKeys,
  workspaceId: string,
  provider: string,
  token: string,
): Promise<string> {
  const version = currentKeyVersion(env);
  if (!version) throw new TokenKeyError("PROVIDER_TOKEN_KEY isn't bound");
  const key = await importKey(env, version);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: additionalData(workspaceId, provider) },
    key,
    new TextEncoder().encode(token),
  );
  return `v${version}.${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

export async function openToken(
  env: TokenKeys,
  workspaceId: string,
  provider: string,
  sealed: string,
): Promise<string> {
  const [, iv, data] = sealed.split(".");
  const version = sealedKeyVersion(sealed);
  if (!version || !iv || !data) throw new Error("unknown token format");
  const key = await importKey(env, version);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(iv), additionalData: additionalData(workspaceId, provider) },
    key,
    fromBase64(data),
  );
  return new TextDecoder().decode(plain);
}

/**
 * `sealed` sealed again with the newest key, or null when it already is. For rotation: opening
 * needs the old key still bound.
 */
export async function resealToken(
  env: TokenKeys,
  workspaceId: string,
  purpose: string,
  sealed: string,
): Promise<string | null> {
  if (sealedKeyVersion(sealed) === currentKeyVersion(env)) return null;
  return sealToken(env, workspaceId, purpose, await openToken(env, workspaceId, purpose, sealed));
}

/** The last four characters, for the dashboard to show which token is saved. */
export const tokenHint = (token: string) => token.slice(-4);

function toBase64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64(text: string) {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
