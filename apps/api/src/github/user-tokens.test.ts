import { decryptOAuthToken, setTokenUtil } from "better-auth/oauth2";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createAuth } from "../auth/auth.ts";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { processWebhook } from "../ingest/webhook-queue.ts";
import { userGitHubToken } from "./installations.ts";
import * as testing from "../testing.ts";
import {
  GitHubRefreshError,
  isExpired,
  isSealedGitHubToken,
  openGitHubToken,
  refreshGitHubToken,
  renewingAccount,
  sealGitHubToken,
} from "./user-tokens.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const options = { clientId: "Iv1.client", clientSecret: "secret" };

describe("refreshGitHubToken", () => {
  test("returns GitHub's new tokens and sends the refresh token", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({
        access_token: "ghu_new",
        refresh_token: "ghr_new",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
        token_type: "bearer",
      }),
    );
    const tokens = await refreshGitHubToken(options, fetcher as typeof fetch)("ghr_old");
    expect(tokens).toMatchObject({ accessToken: "ghu_new", refreshToken: "ghr_new" });
    expect(tokens.accessTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    const body = new URLSearchParams(String(fetcher.mock.calls[0]![1]!.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("ghr_old");
    expect(body.get("client_id")).toBe("Iv1.client");
  });

  test("saves the new tokens itself, retrying a D1 failure, before Better Auth sees them", async () => {
    const { user } = await testing.signIn(env);
    const db = createDb(env.DB);
    const mine = eq(schema.account.userId, user.id);
    await db.update(schema.account).set({ refreshToken: "ghr_mine" }).where(mine);
    const fetcher = async () =>
      Response.json({
        access_token: "ghu_renewed",
        refresh_token: "ghr_renewed",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
        token_type: "bearer",
      });
    // D1 turns the first write away.
    const update = db.update.bind(db);
    const spy = vi.spyOn(db, "update").mockImplementationOnce(
      () =>
        ({
          set: () => ({
            where: () => Promise.reject(new Error("D1_ERROR: internal error; reference = abc")),
          }),
        }) as unknown as ReturnType<typeof update>,
    );

    const [{ id }] = (await db
      .select({ id: schema.account.id })
      .from(schema.account)
      .where(mine)) as [{ id: string }];
    const secret = env.BETTER_AUTH_SECRET;
    await renewingAccount(id, () =>
      refreshGitHubToken({ ...options, db, secret }, fetcher as typeof fetch)("ghr_mine"),
    );
    expect(spy).toHaveBeenCalledTimes(2);
    const [account] = await db
      .select({
        accessToken: schema.account.accessToken,
        refreshToken: schema.account.refreshToken,
      })
      .from(schema.account)
      .where(mine);
    // Saved encrypted, as Better Auth itself would.
    expect(isSealedGitHubToken(account!.accessToken!)).toBe(true);
    expect(await openGitHubToken(secret, account!.accessToken!)).toBe("ghu_renewed");
    expect(await openGitHubToken(secret, account!.refreshToken!)).toBe("ghr_renewed");

    // A second save for the same old token finds it already replaced and leaves the row alone.
    const before = account!.refreshToken;
    await renewingAccount(id, () =>
      refreshGitHubToken({ ...options, db, secret }, fetcher as typeof fetch)("ghr_mine"),
    );
    const [after] = await db
      .select({ refreshToken: schema.account.refreshToken })
      .from(schema.account)
      .where(mine);
    expect(after!.refreshToken).toBe(before);
  });

  test("throws GitHub's reason when it refuses the refresh with a 200", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetcher = async () =>
      Response.json({
        error: "bad_refresh_token",
        error_description: "The refresh token passed is incorrect or expired.",
      });
    const refresh = refreshGitHubToken(options, fetcher as typeof fetch)("ghr_old");
    await expect(refresh).rejects.toBeInstanceOf(GitHubRefreshError);
    await expect(refresh).rejects.toMatchObject({ reason: "bad_refresh_token" });
  });

  test("throws on an HTTP error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetcher = async () => new Response("nope", { status: 500 });
    await expect(
      refreshGitHubToken(options, fetcher as typeof fetch)("ghr_old"),
    ).rejects.toMatchObject({ reason: "http_500" });
  });
});

describe("GitHub token sealing", () => {
  test("reads what Better Auth itself encrypts, so a Better Auth upgrade can't drift unnoticed", async () => {
    // Better Auth's context type is generic over our options; these helpers take the plain one.
    const context = (await createAuth(env).$context) as unknown as Parameters<
      typeof setTokenUtil
    >[1];
    const stored = await setTokenUtil("ghu_from_better_auth", context);
    expect(isSealedGitHubToken(stored!)).toBe(true);
    expect(await openGitHubToken(env.BETTER_AUTH_SECRET, stored!)).toBe("ghu_from_better_auth");
    const ours = await sealGitHubToken(env.BETTER_AUTH_SECRET, "ghu_ours");
    expect(await decryptOAuthToken(ours, context)).toBe("ghu_ours");
  });

  test("opens sealed tokens and passes plain ones from before encryption through", async () => {
    const sealed = await sealGitHubToken("a-secret", "ghu_abc");
    expect(isSealedGitHubToken(sealed)).toBe(true);
    expect(isSealedGitHubToken("ghu_abc")).toBe(false);
    expect(await openGitHubToken("a-secret", sealed)).toBe("ghu_abc");
    expect(await openGitHubToken("a-secret", "ghu_abc")).toBe("ghu_abc");
  });
});

describe("isExpired", () => {
  test("is true only past a known expiry", () => {
    const now = Date.parse("2026-11-25T01:16:50Z");
    expect(isExpired(new Date("2026-11-25T01:15:44Z"), now)).toBe(true);
    expect(isExpired("2026-11-25T09:15:44Z", now)).toBe(false);
    expect(isExpired(null, now)).toBe(false);
    expect(isExpired(undefined, now)).toBe(false);
  });
});

describe("a revoked authorization", () => {
  test("forgets that person's GitHub tokens and no one else's", async () => {
    const db = createDb(env.DB);
    const expiresAt = new Date(Date.now() + 3_600_000);
    await db.insert(schema.user).values([
      { id: "revoker", name: "Revoker", email: "revoker@example.com", emailVerified: true },
      { id: "keeper", name: "Keeper", email: "keeper@example.com", emailVerified: true },
    ]);
    await db.insert(schema.account).values([
      {
        id: "acct-revoker",
        userId: "revoker",
        providerId: "github",
        accountId: "5001",
        accessToken: "ghu_a",
        refreshToken: "ghr_a",
        accessTokenExpiresAt: expiresAt,
      },
      {
        id: "acct-keeper",
        userId: "keeper",
        providerId: "github",
        accountId: "5002",
        accessToken: "ghu_b",
        refreshToken: "ghr_b",
        accessTokenExpiresAt: expiresAt,
      },
    ]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    expect(
      await processWebhook(env, {
        event: "github_app_authorization",
        deliveryId: "d",
        action: "revoked",
        installationId: null,
        receivedAt: new Date().toISOString(),
        senderId: 5001,
      }),
    ).toMatchObject({ handler: "authorization_revoked" });

    const accounts = await db
      .select({
        userId: schema.account.userId,
        accessToken: schema.account.accessToken,
        refreshToken: schema.account.refreshToken,
      })
      .from(schema.account)
      .where(eq(schema.account.providerId, "github"));
    expect(accounts).toEqual(
      expect.arrayContaining([
        { userId: "revoker", accessToken: null, refreshToken: null },
        { userId: "keeper", accessToken: "ghu_b", refreshToken: "ghr_b" },
      ]),
    );
  });
});

describe("userGitHubToken", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("requests that renew the same token at once all get the new one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = createDb(env.DB);
    await db
      .insert(schema.user)
      .values({ id: "racer", name: "Racer", email: "racer@example.com", emailVerified: true });
    await db.insert(schema.account).values({
      id: "acct-racer",
      userId: "racer",
      providerId: "github",
      accountId: "5101",
      accessToken: await sealGitHubToken(env.BETTER_AUTH_SECRET, "ghu_expired"),
      refreshToken: await sealGitHubToken(env.BETTER_AUTH_SECRET, "ghr_once"),
      accessTokenExpiresAt: new Date(Date.now() - 60_000),
    });
    // GitHub renews a refresh token once and refuses every later use of it.
    let renewals = 0;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://github.com/login/oauth/access_token"))
        return realFetch(input, init);
      renewals += 1;
      if (renewals > 1)
        return Response.json({ error: "bad_refresh_token", error_description: "used" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      return Response.json({
        access_token: "ghu_fresh",
        refresh_token: "ghr_next",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
        token_type: "bearer",
      });
    });

    const auth = createAuth(env);
    const tokens = await Promise.all([1, 2, 3].map(() => userGitHubToken(auth, db, "racer")));
    expect(renewals).toBe(3);
    expect(tokens).toEqual(["ghu_fresh", "ghu_fresh", "ghu_fresh"]);
  });

  test("is null when GitHub refuses the renewal and nothing else renewed it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = createDb(env.DB);
    await db
      .insert(schema.user)
      .values({ id: "lapsed", name: "Lapsed", email: "lapsed@example.com", emailVerified: true });
    await db.insert(schema.account).values({
      id: "acct-lapsed",
      userId: "lapsed",
      providerId: "github",
      accountId: "5102",
      accessToken: "ghu_expired",
      refreshToken: await sealGitHubToken(env.BETTER_AUTH_SECRET, "ghr_dead"),
      accessTokenExpiresAt: new Date(Date.now() - 60_000),
    });
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://github.com/login/oauth/access_token"))
        return realFetch(input, init);
      return Response.json({ error: "bad_refresh_token", error_description: "revoked" });
    });
    // It waits about 2.5 seconds for another request's renewal before giving up.
    expect(await userGitHubToken(createAuth(env), db, "lapsed")).toBeNull();
  });
});
