import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { memoryState } from "../../durable-objects/test-state.ts";
import { createTestEnv } from "../../testing.ts";
import {
  ProviderApiError,
  ProviderAuthError,
  ProviderBusyError,
} from "../connections/billing/types.ts";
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
  let state: ReturnType<typeof memoryState>;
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
    state = memoryState();
    accounts = new ProviderAccounts(env, state.ctx.storage as never);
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
    accounts = new ProviderAccounts(env, state.ctx.storage as never);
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

  describe("when the provider can't be read any more", () => {
    const start = Date.now();
    const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);
    const account = {
      held: undefined as AccountLimits["held"],
      rooms: [
        { unit: "jobs", limit: 20, used: 18 },
        { unit: "usd", freeUsd: 5, needsUsd: () => 1 },
      ] as AccountLimits["rooms"],
      seen: [],
    };
    const jobs = (used?: number) => ({ unit: "jobs", limit: 20, ...(used && { used }) });

    beforeEach(async () => {
      vi.useFakeTimers({ now: start, toFake: ["Date"] });
      PROVIDER_LIMITS.depot = { ...madeUp, limitsFor: () => account };
      await connect({ createdAt: new Date(start) });
      await limits();
    });

    test("a 429 is left alone for as long as it says", async () => {
      readAccount.mockRejectedValue(new ProviderBusyError("429 from depot", 90));
      at(61);
      expect(await limits()).toEqual({ ...account, old: true });
      expect(readAccount).toHaveBeenCalledTimes(2);
      at(150);
      await limits();
      expect(readAccount).toHaveBeenCalledTimes(2);
      at(152);
      await limits();
      expect(readAccount).toHaveBeenCalledTimes(3);
      const events = vi.mocked(console.warn).mock.calls.map(([line]) => JSON.stringify(line));
      expect(events.filter((line) => line.includes("provider.account_busy"))).toHaveLength(2);
      expect(events.some((line) => line.includes("provider.account_unreadable"))).toBe(false);
    });

    test("but for 10 minutes at most", async () => {
      readAccount.mockRejectedValue(new ProviderBusyError("429 from depot", 86_400));
      at(61);
      await limits();
      at(660);
      await limits();
      expect(readAccount).toHaveBeenCalledTimes(2);
      at(662);
      await limits();
      expect(readAccount).toHaveBeenCalledTimes(3);
    });

    test("what was in use counts for 2 minutes, credit for 10, and the limit for a day", async () => {
      readAccount.mockRejectedValue(new ProviderApiError("503 from depot"));
      at(119);
      expect((await limits())?.rooms).toEqual([jobs(18), account.rooms![1]]);
      at(121);
      expect((await limits())?.rooms).toEqual([account.rooms![1], jobs()]);
      at(601);
      expect(await limits()).toEqual({ rooms: [jobs()], old: true });
      at(86_399);
      accounts = new ProviderAccounts(env, state.ctx.storage as never);
      expect(await limits()).toEqual({ rooms: [jobs()], old: true });
      expect(withoutAccount).not.toHaveBeenCalled();
      at(86_400);
      accounts = new ProviderAccounts(env, state.ctx.storage as never);
      expect(await limits()).toEqual(oneJob);
    });

    test("an unchanged limit's day starts again when it's read, stored once an hour", async () => {
      const put = vi.spyOn(state.ctx.storage, "put");
      at(3_599);
      await limits();
      expect(put).not.toHaveBeenCalled();
      at(3_700);
      await limits();
      expect(put).toHaveBeenCalledOnce();
      readAccount.mockRejectedValue(new ProviderApiError("503 from depot"));
      at(86_401);
      accounts = new ProviderAccounts(env, state.ctx.storage as never);
      expect(await limits()).toEqual({ rooms: [jobs()], old: true });
    });

    test("a limit on only some repos isn't kept past what was in use", async () => {
      const some = { unit: "jobs", limit: 2, used: 1, someRepos: true } as const;
      PROVIDER_LIMITS.depot = { ...madeUp, limitsFor: () => ({ rooms: [some] }) };
      accounts = new ProviderAccounts(env, state.ctx.storage as never);
      await limits();
      readAccount.mockRejectedValue(new ProviderApiError("503 from depot"));
      at(119);
      expect((await limits())?.rooms).toEqual([some]);
      at(121);
      expect((await limits())?.rooms).toEqual([]);
    });

    test("another key's readings and limits aren't used", async () => {
      readAccount.mockRejectedValue(new ProviderApiError("503 from depot"));
      await db.update(connections).set({ createdAt: new Date(start + 1000) });
      at(61);
      expect(await limits()).toEqual(oneJob);
      expect(withoutAccount).toHaveBeenCalledWith("read_failed", "team");
    });

    test("a refused key goes back to having no reading", async () => {
      readAccount.mockRejectedValue(new ProviderAuthError("401 from depot"));
      at(61);
      expect(await limits()).toEqual(oneJob);
    });

    test("a part that's busy leaves the last whole reading in place", async () => {
      readAccount.mockImplementation(async (ctx) => {
        await ctx.optional(Promise.reject(new ProviderBusyError("429 from depot", 90)));
        return { plan: "team", maxJobs: 0 };
      });
      const limitsFor = vi.fn(() => account);
      PROVIDER_LIMITS.depot = { ...madeUp, limitsFor };
      at(61);
      expect(await limits()).toMatchObject({ old: true });
      expect(limitsFor).toHaveBeenCalledWith({ plan: "team", maxJobs: 20 }, job);
      at(150);
      await limits();
      expect(readAccount).toHaveBeenCalledTimes(2);
    });

    test("a limit in a part that couldn't be read stays saved", async () => {
      readAccount.mockImplementation(async (ctx) => {
        await ctx.optional(Promise.reject(new ProviderApiError("500 from depot")));
        return { plan: "team", maxJobs: 0 };
      });
      PROVIDER_LIMITS.depot = { ...madeUp, limitsFor: () => ({ rooms: [] }) };
      at(61);
      expect(await limits()).toEqual({ rooms: [] });
      readAccount.mockRejectedValue(new ProviderApiError("503 from depot"));
      at(1_000);
      expect(await limits()).toEqual({ rooms: [jobs()], old: true });
    });
  });

  test("a lasting part is read every 10 minutes, and kept while it can't be", async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    await connect();
    const part = vi.fn(async () => 8);
    readAccount.mockImplementation(async (ctx) => ({
      plan: "team",
      maxJobs: await ctx.lasting("limit", part),
    }));
    const eight = { rooms: [{ unit: "jobs", limit: 8 }] };
    expect(await limits()).toEqual(eight);
    vi.setSystemTime(start + 9 * 60_000);
    expect(await limits()).toEqual(eight);
    expect(part).toHaveBeenCalledTimes(1);
    part.mockRejectedValueOnce(new ProviderApiError("503 from depot"));
    vi.setSystemTime(start + 11 * 60_000);
    expect(await limits()).toEqual(eight);
    part.mockResolvedValue(16);
    vi.setSystemTime(start + 13 * 60_000);
    expect(await limits()).toEqual({ rooms: [{ unit: "jobs", limit: 16 }] });
  });
});
