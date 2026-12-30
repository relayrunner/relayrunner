import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { createTestEnv } from "../../testing.ts";
import type { QuietRobotJob, QuietRobotPool } from "./billing/quietrobot.ts";
import { sealToken } from "./provider-tokens.ts";
import {
  quietRobotFull,
  quietRobotHeld,
  quietRobotSeen,
  quietRobotStuck,
  readQuietRobotAccount,
} from "./quietrobot-account.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const LABEL = "quietrobot-4cpu";
const REPO = "acme/web";
const NOW = Date.parse("2026-12-29T12:00:00Z");

const pool = (over: Partial<QuietRobotPool> = {}): QuietRobotPool => ({
  owner: "Acme",
  repositories: null,
  maxRunners: 2,
  enabled: true,
  ...over,
});
const job = (over: Partial<QuietRobotJob> = {}): QuietRobotJob => ({
  runId: 1,
  repo: REPO,
  label: LABEL,
  createdAt: new Date(NOW - 5 * 60_000),
  done: false,
  waitingFor: null,
  ...over,
});

test("quietRobotHeld says when nothing starts at all", () => {
  expect(quietRobotHeld({ creditReady: null, pools: null }, REPO)).toBeNull();
  expect(quietRobotHeld({ creditReady: false, pools: null }, REPO)).toEqual({
    reason: "no_credit",
  });
  const off = pool({ enabled: false });
  expect(quietRobotHeld({ creditReady: true, pools: [off] }, REPO)).toEqual({ reason: "paused" });
  // Another connection still runs the repo's jobs, or this one never did.
  expect(quietRobotHeld({ creditReady: true, pools: [off, pool()] }, REPO)).toBeNull();
  expect(quietRobotHeld({ creditReady: true, pools: [off] }, "other/web")).toBeNull();
});

describe("quietRobotFull", () => {
  test("counts running and just-sent jobs against the plan", () => {
    const free = { limit: 1, pools: null, jobs: [] };
    const full = { used: 1, needs: 1, limit: 1, unit: "jobs", plan: true };
    expect(quietRobotFull(free, [], REPO)).toBeNull();
    expect(quietRobotFull(free, [LABEL], REPO)).toEqual(full);
    expect(quietRobotFull(free, ["depot-ubuntu-24.04"], REPO)).toBeNull();
    expect(quietRobotFull({ ...free, jobs: [job({ repo: "acme/api" })] }, [], REPO)).toEqual(full);
    expect(quietRobotFull({ ...free, jobs: [job({ done: true })] }, [], REPO)).toBeNull();
  });

  test("counts only a connection's own jobs against its limit", () => {
    const pools = [pool({ repositories: ["web"] })];
    const reading = { limit: null, pools, jobs: [job(), job({ repo: "acme/api" })] };
    expect(quietRobotFull(reading, [], REPO)).toBeNull();
    expect(quietRobotFull(reading, [LABEL], REPO)).toMatchObject({ used: 2, limit: 2 });
    expect(quietRobotFull(reading, [LABEL], "acme/api")).toBeNull();
  });
});

test("quietRobotStuck counts the jobs that wait for the same room", () => {
  const stuck = (over: Partial<QuietRobotJob>, repo = REPO) =>
    quietRobotStuck(
      { jobs: [job(over)], pools: [pool({ repositories: ["web"] })] },
      repo,
      LABEL,
      NOW,
    )?.jobs ?? 0;
  expect(stuck({ waitingFor: "plan_limit", repo: "other/x", label: "quietrobot" })).toBe(1);
  expect(stuck({ waitingFor: "plan_limit", createdAt: new Date(NOW - 30_000) })).toBe(0);
  expect(stuck({ waitingFor: "budget" })).toBe(1);
  expect(stuck({ waitingFor: "budget" }, "acme/api")).toBe(0);
  expect(stuck({ waitingFor: "capacity" })).toBe(1);
  expect(stuck({ waitingFor: "capacity", label: "quietrobot-ultra" })).toBe(0);
  expect(stuck({ waitingFor: "retrying" })).toBe(0);
  expect(stuck({})).toBe(0);
});

test("quietRobotSeen leaves out jobs without a run", () => {
  expect(quietRobotSeen({ jobs: [job({ done: true }), job({ runId: null })] })).toEqual([
    { runId: 1, label: LABEL, seenAt: NOW - 5 * 60_000, done: true },
  ]);
});

describe("readQuietRobotAccount", () => {
  let env: Env;
  let usage: () => Response;
  let jobs: () => Response;
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    if (path === "/usage") return usage();
    if (path === "/github-runners/setup") return json({ credit: { ready: true, status: "none" } });
    return path === "/github-runners/jobs" ? jobs() : json({ pools: [] });
  });
  const read = () =>
    readQuietRobotAccount(env, createDb(env.DB), "w1", fetcher as unknown as typeof fetch);
  const row = async () => (await createDb(env.DB).select().from(schema.providerConnection))[0]!;
  const assumed = { limit: 1, creditReady: null, pools: null, jobs: null, assumed: true };

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetcher.mockClear();
    env = {
      ...(await createTestEnv()),
      PROVIDER_TOKEN_KEY: { get: async () => Buffer.alloc(32, 7).toString("base64") },
    } as unknown as Env;
    usage = () => json({ plan: { id: "free" }, limits: { concurrent: 1 } });
    jobs = () => json({ jobs: [] });
  });

  const connect = async (plan: string | null) => {
    await env.DB.prepare(
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', 1, 1)",
    ).run();
    await env.DB.prepare(
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', 1)",
    ).run();
    await createDb(env.DB)
      .insert(schema.providerConnection)
      .values({
        workspaceId: "w1",
        provider: "quietrobot",
        token: await sealToken(env, "w1", "quietrobot", "qr_live_test"),
        tokenHint: "test",
        options: {},
        plan,
      });
  };

  test("without a connection, asks nothing and assumes an account without a card", async () => {
    expect(await read()).toEqual(assumed);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("reads the account and keeps its plan up to date", async () => {
    await connect("payg");
    expect(await read()).toEqual({ limit: 1, creditReady: true, pools: [], jobs: [] });
    expect((await row()).plan).toBe("free");
  });

  test("keeps to the limit it knows when only the jobs can't be read", async () => {
    await connect("free");
    jobs = () => json({}, 500);
    expect(await read()).toMatchObject({ limit: 1, creditReady: true, jobs: null });
  });

  test("an ended key is marked and not tried again, and the one-job limit stays", async () => {
    await connect("free");
    usage = () => json({ error: { code: "unauthorized" } }, 401);
    expect(await read()).toEqual(assumed);
    expect(await row()).toMatchObject({ failure: "token_rejected", plan: "free" });
    fetcher.mockClear();
    expect(await read()).toEqual(assumed);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("a refused key on a paid plan leaves one job at a time too", async () => {
    await connect("pro");
    usage = () => json({}, 401);
    expect(await read()).toEqual(assumed);
    expect(await read()).toEqual(assumed);
  });

  test("an outage keeps to what the key last showed", async () => {
    await connect("pro");
    usage = () => json({}, 500);
    const { assumed: _, ...unlimited } = { ...assumed, limit: null };
    expect(await read()).toEqual(unlimited);
    expect((await row()).failure).toBeNull();
    await createDb(env.DB).update(schema.providerConnection).set({ plan: null });
    expect(await read()).toEqual(assumed);
  });
});
