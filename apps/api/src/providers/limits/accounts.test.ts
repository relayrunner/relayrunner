import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { createTestEnv } from "../../testing.ts";
import { ProviderApiError, ProviderAuthError } from "../connections/billing/types.ts";
import { sealToken } from "../connections/provider-tokens.ts";
import { ProviderAccounts } from "./accounts.ts";
import { PROVIDER_LIMITS } from "./index.ts";
import type { AccountLimits, LimitedJob, ProviderLimits, Unreadable } from "./types.ts";

interface MadeUpAccount {
  plan: string;
  maxJobs: number;
}

// Depot stands in for a provider with limits.
describe("ProviderAccounts", () => {
  const connections = schema.providerConnection;
  const job = { repo: "acme/app", label: "depot-ubuntu-24.04" };
  const readAccount = vi.fn<ProviderLimits<MadeUpAccount>["readAccount"]>();
  const oneJob: AccountLimits = { rooms: [{ unit: "jobs", limit: 1 }] };
  const withoutAccount = vi.fn((_why: Unreadable, _lastPlan: string | null) => oneJob);
  const madeUp: ProviderLimits<MadeUpAccount> = {
    reuseMs: 60_000,
    readAccount,
    limitsFor: ({ maxJobs }: MadeUpAccount, { label }: LimitedJob) =>
      label.endsWith("-16")
        ? { held: { reason: "no_credit" } }
        : { rooms: [{ unit: "jobs", limit: maxJobs }] },
    planOf: ({ plan }) => plan,
    withoutAccount,
  };
  let env: Env;
  let db: Db;
  let accounts: ProviderAccounts;
  const limits = (label = job.label) => accounts.limitsFor(db, "w1", "depot", { ...job, label });
  const connect = async (changes: Partial<typeof connections.$inferInsert> = {}) =>
    db.insert(connections).values({
      workspaceId: "w1",
      provider: "depot",
      token: await sealToken(env, "w1", "depot", "made-up-key"),
      tokenHint: "-key",
      options: { region: "eu" },
      ...changes,
    });
  const connection = async () =>
    (await db.select().from(connections).where(eq(connections.workspaceId, "w1")))[0];

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    env = {
      ...(await createTestEnv()),
      PROVIDER_TOKEN_KEY: { get: async () => Buffer.alloc(32, 7).toString("base64") },
    } as unknown as Env;
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'User', 1, 1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', 1)",
    ])
      await env.DB.prepare(sql).run();
    db = createDb(env.DB);
    accounts = new ProviderAccounts(env);
    readAccount.mockReset().mockResolvedValue({ plan: "team", maxJobs: 20 });
    withoutAccount.mockClear();
    PROVIDER_LIMITS.depot = madeUp;
  });
  afterEach(() => {
    delete PROVIDER_LIMITS.depot;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("a provider with no limits file has none to say", async () => {
    expect(await accounts.limitsFor(db, "w1", "blacksmith", job)).toBeNull();
  });

  test("reads the account once for many jobs, with the connection's key and options", async () => {
    await connect();
    const answers = await Promise.all([limits(), limits("depot-ubuntu-24.04-16"), limits()]);
    expect(answers).toEqual([
      { rooms: [{ unit: "jobs", limit: 20 }] },
      { held: { reason: "no_credit" } },
      { rooms: [{ unit: "jobs", limit: 20 }] },
    ]);
    expect(readAccount).toHaveBeenCalledTimes(1);
    expect(readAccount.mock.calls[0][0]).toMatchObject({
      token: "made-up-key",
      options: { region: "eu" },
    });
    expect((await connection()).plan).toBe("team");
  });

  test("without a connection, the provider's file says what to assume", async () => {
    expect(await limits()).toEqual(oneJob);
    expect(withoutAccount).toHaveBeenCalledWith("not_connected", null);
    PROVIDER_LIMITS.depot = { ...madeUp, withoutAccount: undefined };
    expect(await limits()).toEqual({});
  });

  test("a refused key is marked, and isn't tried again", async () => {
    await connect({ plan: "team" });
    readAccount.mockRejectedValue(new ProviderAuthError("401 from depot"));
    expect(await limits()).toEqual(oneJob);
    expect(await connection()).toMatchObject({
      failure: "token_rejected",
      error: "401 from depot",
    });
    accounts = new ProviderAccounts(env);
    await limits();
    expect(withoutAccount.mock.calls).toEqual([
      ["token_rejected", "team"],
      ["token_rejected", "team"],
    ]);
    expect(readAccount).toHaveBeenCalledTimes(1);
  });

  test("an outage gives the last plan, and is asked again before a good reading would be", async () => {
    await connect({ plan: "team" });
    readAccount.mockRejectedValueOnce(new ProviderApiError("503 from depot"));
    const now = Date.now();
    vi.useFakeTimers({ now, toFake: ["Date"] });
    await Promise.all([limits(), limits()]);
    expect(withoutAccount).toHaveBeenCalledWith("read_failed", "team");
    expect((await connection()).failure).toBeNull();
    expect(readAccount).toHaveBeenCalledTimes(1);
    vi.setSystemTime(now + 11_000);
    expect(await limits()).toEqual({ rooms: [{ unit: "jobs", limit: 20 }] });
    vi.setSystemTime(now + 60_000);
    await limits();
    expect(readAccount).toHaveBeenCalledTimes(2);
    vi.setSystemTime(now + 72_000);
    await limits();
    expect(readAccount).toHaveBeenCalledTimes(3);
  });
});
