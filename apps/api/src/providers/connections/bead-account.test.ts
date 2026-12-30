import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { createTestEnv } from "../../testing.ts";
import {
  beadCredit,
  beadHeld,
  type BeadReading,
  beadSeen,
  beadSizeFull,
  beadStuck,
  readBeadAccount,
} from "./bead-account.ts";
import { sealToken } from "./provider-tokens.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const NOW = Date.parse("2026-12-28T12:00:00Z");

const reading = (changes: Partial<BeadReading> = {}): BeadReading => ({
  suspended: false,
  labels: [
    { label: "bead-small", size: "small", usdPerMinute: 0.001 },
    { label: "bead", size: "medium", usdPerMinute: 0.002 },
  ],
  balance: { freeUsd: 1.5, reservedUsd: 0 },
  fullSizes: [],
  jobs: [],
  ...changes,
});

const queued = (changes: Partial<NonNullable<BeadReading["jobs"]>[number]> = {}) => ({
  runId: 1,
  label: "bead",
  createdAt: new Date(NOW - 5 * 60_000),
  waiting: true,
  reason: null,
  ...changes,
});

describe("beadCredit", () => {
  test("a job fits until its full time limit isn't covered, counting the jobs just sent", () => {
    expect(beadCredit(reading(), ["bead"], "bead")).toBeNull();
    // Jobs sent to other providers don't use bead's credit.
    expect(beadCredit(reading(), ["bead", "depot-ubuntu-24.04"], "bead")).toBeNull();
    expect(beadCredit(reading(), ["bead", "bead-small"], "bead")).toEqual({
      cause: "credit",
      needsUsd: 0.75,
      freeUsd: 0.375,
      totalUsd: 1.5,
    });
    expect(beadCredit(reading(), ["bead", "bead-small"], "bead-small")).toBeNull();
  });

  test("jobs bead has waiting are ahead of it, and started ones are already set aside", () => {
    const jobs = [queued(), queued({ waiting: false })];
    expect(beadCredit(reading({ jobs }), [], "bead")).toBeNull();
    expect(beadCredit(reading({ jobs }), ["bead"], "bead")).toMatchObject({ freeUsd: 0 });
  });

  test("credit set aside for running jobs counts toward the total", () => {
    const balance = { freeUsd: 0, reservedUsd: 0.75 };
    expect(beadCredit(reading({ balance }), [], "bead")).toMatchObject({ totalUsd: 0.75 });
  });

  test("a snapshot's label costs what its size does", () => {
    const balance = { freeUsd: 0.5, reservedUsd: 0 };
    expect(beadCredit(reading({ balance }), [], "bead-small-snapshot-ci-rust")).toBeNull();
    expect(beadCredit(reading({ balance }), [], "bead-snapshot-ci-rust")).toMatchObject({
      needsUsd: 0.75,
    });
  });

  test("takes the job when bead didn't say", () => {
    expect(beadCredit(reading({ balance: null }), [], "bead")).toBeNull();
    expect(beadCredit(reading({ labels: [] }), [], "bead")).toBeNull();
  });
});

test("beadSizeFull goes by the label's size", () => {
  const fullSizes = ["medium"];
  expect(beadSizeFull(reading({ fullSizes }), "bead")).toEqual({ cause: "size" });
  expect(beadSizeFull(reading({ fullSizes }), "bead-small")).toBeNull();
  expect(beadSizeFull(reading({ fullSizes: null }), "bead")).toBeNull();
});

test("beadStuck counts the label's jobs left waiting for over a minute", () => {
  const stuck = (job: Parameters<typeof queued>[0], label = "bead") =>
    beadStuck(reading({ jobs: [queued({ reason: "capacity", ...job })] }), label, NOW);
  expect(stuck({})).toEqual({ jobs: 1, minutes: 1 });
  expect(stuck({}, "bead-small")).toBeNull();
  expect(stuck({ createdAt: new Date(NOW - 30_000) })).toBeNull();
  expect(stuck({ waiting: false })).toBeNull();
  expect(stuck({ reason: null })).toBeNull();
  expect(stuck({ reason: "insufficient_funds" })).toBeNull();
});

test("beadHeld and beadSeen", () => {
  expect(beadHeld(null)).toBeNull();
  expect(beadHeld(reading())).toBeNull();
  expect(beadHeld(reading({ suspended: true }))).toEqual({ reason: "app_suspended" });
  expect(beadSeen(reading({ jobs: [queued(), queued({ runId: null })] }))).toHaveLength(1);
});

describe("readBeadAccount", () => {
  let env: Env;
  const answers: Record<string, () => Response> = {};
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    answers[new URL(String(input)).pathname]!(),
  );
  const read = () =>
    readBeadAccount(env, createDb(env.DB), "w1", fetcher as unknown as typeof fetch);
  const connections = (account_login: string) => () =>
    json({
      connections: [{ installation_id: 70, account_login, suspended: false }],
      labels: [{ label: "bead", size: "medium", usd_per_minute: "0.002" }],
    });

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetcher.mockClear();
    env = {
      ...(await createTestEnv()),
      PROVIDER_TOKEN_KEY: { get: async () => Buffer.alloc(32, 7).toString("base64") },
    } as unknown as Env;
    Object.assign(answers, {
      "/ci/github/connections": connections("Acme"),
      "/billing/balance": () =>
        json({ tier: "funded", paid_available_usd: "4.5", reserved_usd: "0" }),
      "/pricing": () => json({ sizes: [{ id: "medium", admission_available: true }] }),
      "/ci/github/jobs": () => json({ jobs: [] }),
    });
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
        provider: "bead",
        token: await sealToken(env, "w1", "bead", "bead-key-1234"),
        tokenHint: "1234",
        options: { organization: "acme" },
      } as never);
  };

  test("asks nothing without a connection", async () => {
    expect(await read()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("reads the credit, sizes and the account's jobs", async () => {
    await connect();
    expect(await read()).toEqual({
      suspended: false,
      labels: [{ label: "bead", size: "medium", usdPerMinute: 0.002 }],
      balance: { freeUsd: 4.5, reservedUsd: 0 },
      fullSizes: [],
      jobs: [],
    });
  });

  test("a part bead doesn't answer leaves the others", async () => {
    await connect();
    answers["/pricing"] = () => json({}, 500);
    expect(await read()).toMatchObject({ fullSizes: null, balance: { freeUsd: 4.5 } });
  });

  test("an organization that doesn't run the account's jobs says nothing of them", async () => {
    await connect();
    answers["/ci/github/connections"] = connections("other");
    expect(await read()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("a refused key is marked, and not tried again", async () => {
    await connect();
    answers["/ci/github/connections"] = () => json({ message: "Unauthorized" }, 401);
    expect(await read()).toBeNull();
    const [row] = await createDb(env.DB).select().from(schema.providerConnection);
    expect(row!.failure).toBe("token_rejected");
    fetcher.mockClear();
    expect(await read()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
