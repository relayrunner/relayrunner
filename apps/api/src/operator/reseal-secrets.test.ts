import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { isSealedGitHubToken, openGitHubToken } from "../github/user-tokens.ts";
import {
  openToken,
  sealedKeyVersion,
  sealToken,
} from "../providers/connections/provider-tokens.ts";
import * as testing from "../testing.ts";
import { backlogText, resealBacklog, resealSecrets } from "./reseal-secrets.ts";

const key = () => {
  const value = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  return { get: async () => value } as unknown as Env["PROVIDER_TOKEN_KEY"];
};
const V1 = key();
const V2 = key();
let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv({ env: { PROVIDER_TOKEN_KEY: V1 } });
});

describe("resealSecrets", () => {
  test("moves values onto the newest key and encrypts plain GitHub tokens", async () => {
    const { cookie, user } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme-reseal");
    const db = createDb(env.DB);
    await db.insert(schema.providerConnection).values({
      workspaceId: workspace.id,
      provider: "depot",
      token: await sealToken(env, workspace.id, "depot", "depot-token"),
      tokenHint: "oken",
      options: {},
    });
    await db
      .update(schema.account)
      .set({ refreshToken: "ghr_plain" })
      .where(eq(schema.account.userId, user.id));

    const rotated = { ...env, PROVIDER_TOKEN_KEY_V2: V2 } as Env;
    const before = await resealBacklog(rotated);
    expect(before.sealed["provider_connection.token"]).toBeGreaterThanOrEqual(1);
    expect(before.githubTokens).toBeGreaterThanOrEqual(1);

    // Run until nothing is left, as the operator would.
    for (let pass = 0; pass < 10 && backlogText(await resealBacklog(rotated)) !== "nothing"; pass++)
      await resealSecrets(rotated);
    expect(backlogText(await resealBacklog(rotated))).toBe("nothing");

    const [connection] = await db
      .select({ token: schema.providerConnection.token })
      .from(schema.providerConnection)
      .where(eq(schema.providerConnection.workspaceId, workspace.id));
    expect(sealedKeyVersion(connection!.token)).toBe(2);
    expect(await openToken(rotated, workspace.id, "depot", connection!.token)).toBe("depot-token");
    // Once moved, the old key isn't needed to open it.
    const retired = { ...env, PROVIDER_TOKEN_KEY: undefined, PROVIDER_TOKEN_KEY_V2: V2 } as Env;
    expect(await openToken(retired, workspace.id, "depot", connection!.token)).toBe("depot-token");

    const [account] = await db
      .select({
        accessToken: schema.account.accessToken,
        refreshToken: schema.account.refreshToken,
      })
      .from(schema.account)
      .where(eq(schema.account.userId, user.id));
    expect(isSealedGitHubToken(account!.accessToken!)).toBe(true);
    expect(await openGitHubToken(env.BETTER_AUTH_SECRET, account!.refreshToken!)).toBe("ghr_plain");
  });

  test("a value sealed with an unbound key version says which key is missing", async () => {
    const rotated = { ...env, PROVIDER_TOKEN_KEY_V2: V2 } as Env;
    const sealed = await sealToken(rotated, "w", "depot", "x");
    await expect(openToken(env, "w", "depot", sealed)).rejects.toMatchObject({
      code: "TOKEN_STORAGE_UNAVAILABLE",
    });
  });
});
