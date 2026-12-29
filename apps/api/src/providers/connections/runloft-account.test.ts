import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { createTestEnv } from "../../testing.ts";
import type { RunloftBalance, RunloftJob } from "./billing/runloft.ts";
import { sealToken } from "./provider-tokens.ts";
import {
  readRunloftAccount,
  runloftCredit,
  runloftHeld,
  type RunloftReading,
  runloftSeen,
} from "./runloft-account.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const SMALL = "runloft-ubuntu-24.04";
const LARGE = "runloft-ubuntu-24.04-4cpu";

const reading = (balance: Partial<RunloftBalance> = {}, jobs: RunloftJob[] = []) =>
  ({
    balance: {
      creditUsd: 5,
      freeMinutes: 0,
      heldUsd: 0,
      waiting: [],
      blocked: null,
      ...balance,
    },
    jobs,
  }) satisfies RunloftReading;

/** How many jobs on `label` fit at once. */
function fits(label: string, balance: Partial<RunloftBalance>) {
  const sent: string[] = [];
  while (!runloftCredit(reading(balance), sent, label)) sent.push(label);
  return sent.length;
}

describe("runloftCredit", () => {
  test("as many jobs fit as Runloft's limits page says", () => {
    expect(fits(SMALL, { creditUsd: 0, freeMinutes: 3000 })).toBe(8);
    expect(fits(LARGE, { creditUsd: 0, freeMinutes: 3000 })).toBe(4);
    expect(fits(SMALL, { creditUsd: 5 })).toBe(4);
    expect(fits(LARGE, { creditUsd: 5 })).toBe(2);
    expect(fits(LARGE, { creditUsd: 2.16 })).toBe(1);
  });

  test("the short labels cost what the full ones do", () => {
    expect(fits("runloft-2cpu", { creditUsd: 5 })).toBe(4);
    expect(fits("runloft-4cpu", { creditUsd: 5 })).toBe(2);
  });

  test("running, waiting and just-sent jobs come first", () => {
    expect(runloftCredit(reading({ heldUsd: 2.16 }), [], LARGE)).toBeNull();
    expect(runloftCredit(reading({ heldUsd: 2.16 }), [SMALL], LARGE)).toEqual({
      cause: "credit",
      needsUsd: 2.16,
      freeUsd: expect.closeTo(1.76),
    });
    const waiting = [
      { vcpus: 2, jobs: 1 },
      { vcpus: 4, jobs: 1 },
    ];
    expect(runloftCredit(reading({ waiting }), [], SMALL)).toBeNull();
    expect(runloftCredit(reading({ waiting }), [], LARGE)).toMatchObject({
      freeUsd: expect.closeTo(1.76),
    });
    // Jobs sent to other providers don't use Runloft's balance.
    expect(runloftCredit(reading({ heldUsd: 2.16 }), ["depot-ubuntu-24.04-4"], LARGE)).toBeNull();
  });
});

test("runloftHeld says when nothing starts at all", () => {
  expect(runloftHeld(null)).toBeNull();
  expect(runloftHeld(reading())).toBeNull();
  // A balance too low for one job is the job's to say, by its size.
  expect(runloftHeld(reading({ creditUsd: 0.5, blocked: "insufficient_balance" }))).toBeNull();
  expect(runloftHeld(reading({ creditUsd: 0 }))).toEqual({ reason: "out_of_credit" });
  // An unpaid balance comes off the free minutes.
  expect(runloftHeld(reading({ creditUsd: -1, freeMinutes: 100 }))).toEqual({
    reason: "out_of_credit",
  });
  expect(runloftHeld(reading({ blocked: "spend_limit_reached" }))).toEqual({
    reason: "spend_cap",
  });
  expect(runloftHeld(reading({ blocked: "banned" }))).toEqual({ reason: "account_suspended" });
});

test("runloftSeen leaves out jobs the balance doesn't count yet", () => {
  const job = { owner: "acme", runId: 1, label: SMALL, queuedAt: new Date(5), unread: false };
  expect(
    runloftSeen(reading({}, [job, { ...job, unread: true }, { ...job, runId: null }])),
  ).toEqual([{ runId: 1, label: SMALL, seenAt: 5, done: false }]);
});

describe("readRunloftAccount", () => {
  let env: Env;
  let answer: () => Response;
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    new URL(String(input)).pathname.endsWith("/jobs") ? json({ items: [] }) : answer(),
  );
  const read = () =>
    readRunloftAccount(
      env,
      createDb(env.DB),
      "w1",
      fetcher as unknown as typeof fetch,
      new Date("2026-12-29T12:00:00Z"),
    );

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetcher.mockClear();
    env = {
      ...(await createTestEnv()),
      PROVIDER_TOKEN_KEY: { get: async () => Buffer.alloc(32, 7).toString("base64") },
    } as unknown as Env;
    answer = () => json({ creditCents: 450, freeMinutesLeft: 20, heldCents: 108 });
  });

  const connect = async () => {
    const now = Date.now();
    await env.DB.prepare(
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
    )
      .bind(now)
      .run();
    await createDb(env.DB)
      .insert(schema.providerConnection)
      .values({
        workspaceId: "w1",
        provider: "runloft",
        token: await sealToken(env, "w1", "runloft", "rl_test_1234"),
        tokenHint: "1234",
        options: { account: "42", organization: "acme" },
      } as never);
  };

  test("asks nothing without a connection", async () => {
    expect(await read()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("reads the account's balance and jobs", async () => {
    await connect();
    expect(await read()).toMatchObject({
      balance: { creditUsd: 4.5, freeMinutes: 20, heldUsd: 1.08 },
      jobs: [],
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "https://runloft.dev/api/accounts/42/overview?month=2026-12",
      "https://runloft.dev/api/accounts/42/jobs?cursor=&status=",
    ]);
  });

  test("an outage or an answer without a balance reads as nothing", async () => {
    await connect();
    for (const broken of [() => json({}, 500), () => json({ creditCents: 450 })]) {
      answer = broken;
      expect(await read()).toBeNull();
    }
    const [row] = await createDb(env.DB).select().from(schema.providerConnection);
    expect(row!.failure).toBeNull();
  });

  test("a refused token is marked, and not tried again", async () => {
    await connect();
    answer = () => json({ error: "unauthorized", message: "Sign in required" }, 401);
    expect(await read()).toBeNull();
    const [row] = await createDb(env.DB).select().from(schema.providerConnection);
    expect(row!.failure).toBe("token_rejected");
    fetcher.mockClear();
    expect(await read()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
