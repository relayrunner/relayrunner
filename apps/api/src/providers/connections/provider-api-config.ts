// How RelayRunner reaches a provider's compute (src/providers/compute/): the key the provider issued
// RelayRunner's partner account and, for a provider that implements the Provider API, the base URL to
// call. Kept in provider_api and set in the provider's console (routes/provider-account.ts). A
// provider whose own adapter knows its API saves only the key. The key is sealed like provider
// tokens; only its last four characters ever leave the API.
import { eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { openToken, sealToken, type TokenKeys, tokenHint } from "./provider-tokens.ts";

// The sealed key's associated data names the table, so it can't be opened as another kind of token.
const SEAL_SCOPE = "provider-api";

/** What the console shows: the URL, and which key is saved. */
export interface ProviderApiSettings {
  baseUrl: string | null;
  keyHint: string | null;
  updatedAt: number | null;
}

export async function readProviderApiSettings(
  db: Db,
  provider: string,
): Promise<ProviderApiSettings> {
  const [row] = await db
    .select({
      baseUrl: schema.providerApi.baseUrl,
      keyHint: schema.providerApi.keyHint,
      updatedAt: schema.providerApi.updatedAt,
    })
    .from(schema.providerApi)
    .where(eq(schema.providerApi.provider, provider));
  return {
    baseUrl: row?.baseUrl ?? null,
    keyHint: row?.keyHint ?? null,
    updatedAt: row?.updatedAt.getTime() ?? null,
  };
}

/**
 * Saves the key when one is given (a blank key keeps the saved one), and the base URL when one is
 * given (left out, the saved one stays). Returns what changed.
 */
export async function saveProviderApiSettings(
  db: Db,
  env: TokenKeys,
  provider: string,
  input: { baseUrl?: string; apiKey?: string },
  by: string,
): Promise<{ url: boolean; key: boolean }> {
  const before = await readProviderApiSettings(db, provider);
  const key = input.apiKey ? input.apiKey.trim() : "";
  const sealed = key ? await sealToken(env, SEAL_SCOPE, provider, key) : null;
  const now = new Date();
  const values = {
    ...(input.baseUrl !== undefined && { baseUrl: input.baseUrl }),
    ...(sealed && { apiKey: sealed, keyHint: tokenHint(key) }),
    updatedAt: now,
    updatedBy: by,
  };
  await db
    .insert(schema.providerApi)
    .values({ provider, ...values })
    .onConflictDoUpdate({ target: schema.providerApi.provider, set: values });
  return {
    url: input.baseUrl !== undefined && before.baseUrl !== input.baseUrl,
    key: !!sealed,
  };
}

/** The opened key and the saved base URL (null when there's none), or null until a key is saved. */
export async function providerApiCredentials(
  db: Db,
  env: TokenKeys,
  provider: string,
): Promise<{ baseUrl: string | null; key: string } | null> {
  const [row] = await db
    .select({ baseUrl: schema.providerApi.baseUrl, apiKey: schema.providerApi.apiKey })
    .from(schema.providerApi)
    .where(eq(schema.providerApi.provider, provider));
  if (!row?.apiKey) return null;
  return { baseUrl: row.baseUrl, key: await openToken(env, SEAL_SCOPE, provider, row.apiKey) };
}

/** Whether a provider has a key saved, read cheaply for every pick. */
export async function hasProviderApi(db: Db, provider: string) {
  const [row] = await db
    .select({ apiKey: schema.providerApi.apiKey })
    .from(schema.providerApi)
    .where(eq(schema.providerApi.provider, provider));
  return !!row?.apiKey;
}
