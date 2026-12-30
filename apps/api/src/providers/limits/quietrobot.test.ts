import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { QuietRobotJob, QuietRobotPool } from "../connections/billing/quietrobot.ts";
import { ProviderAuthError } from "../connections/billing/types.ts";
import { quietrobot, type QuietRobotAccount } from "./quietrobot.ts";
import { limitsContext, noRoomFor } from "./testing.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const LABEL = "quietrobot-4cpu";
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
  repo: "acme/app",
  label: LABEL,
  createdAt: new Date(NOW - 5 * 60_000),
  done: false,
  waitingFor: null,
  ...over,
});
const account = (over: Partial<QuietRobotAccount> = {}): QuietRobotAccount => ({
  plan: "free",
  limit: 1,
  creditReady: true,
  pools: null,
  jobs: [],
  ...over,
});
const limitsFor = (over: Partial<QuietRobotAccount>, repo = "acme/app") =>
  quietrobot.limitsFor(account(over), { repo, label: LABEL });
/** What stops a job of acme/app. */
const noRoom = (over: Partial<QuietRobotAccount>, sent: string[] = []) =>
  noRoomFor("quietrobot", quietrobot, account(over), sent, LABEL);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

test("says when nothing starts at all", () => {
  const off = pool({ enabled: false });
  expect(limitsFor({ creditReady: null }).held).toBeUndefined();
  expect(limitsFor({ creditReady: false }).held).toEqual({ reason: "no_credit" });
  expect(limitsFor({ pools: [off] }).held).toEqual({ reason: "paused" });
  // Another connection still runs the repo's jobs, or this one never did.
  expect(limitsFor({ pools: [off, pool()] }).held).toBeUndefined();
  expect(limitsFor({ pools: [off] }, "other/web").held).toBeUndefined();
});

describe("the room it has", () => {
  test("counts running and just-sent jobs against the plan", () => {
    const full = { used: 1, needs: 1, limit: 1, unit: "jobs", plan: true };
    expect(noRoom({})).toBeNull();
    expect(noRoom({}, [LABEL])).toEqual(full);
    expect(noRoom({}, ["depot-ubuntu-24.04"])).toBeNull();
    expect(noRoom({ jobs: [job({ repo: "acme/api" })] })).toEqual(full);
    expect(noRoom({ jobs: [job({ done: true })] })).toBeNull();
  });

  test("counts only a connection's own jobs against its limit", () => {
    const pools = [pool({ repositories: ["app"] })];
    const paid = { limit: null, pools, jobs: [job(), job({ repo: "acme/api" })] };
    expect(noRoom(paid)).toBeNull();
    expect(noRoom(paid, [LABEL])).toMatchObject({ used: 2, limit: 2 });
    expect(limitsFor(paid, "acme/api").rooms).toEqual([]);
  });

  test("leaves the count to the Router when the jobs can't be read", () => {
    expect(limitsFor({ jobs: null, pools: [pool()] }).rooms).toEqual([{ unit: "jobs", limit: 1 }]);
  });
});

test("is backed up behind jobs that wait for the same room", () => {
  const stuck = (over: Partial<QuietRobotJob>, repo?: string) =>
    limitsFor({ limit: null, jobs: [job(over)], pools: [pool({ repositories: ["app"] })] }, repo)
      .busy;
  const backedUp = { backlog: { jobs: 1, minutes: 1 } };
  expect(stuck({ waitingFor: "plan_limit", repo: "other/x", label: "quietrobot" })).toEqual(
    backedUp,
  );
  expect(stuck({ waitingFor: "plan_limit", createdAt: new Date(NOW - 30_000) })).toBeUndefined();
  expect(stuck({ waitingFor: "budget" })).toEqual(backedUp);
  expect(stuck({ waitingFor: "budget" }, "acme/api")).toBeUndefined();
  expect(stuck({ waitingFor: "capacity" })).toEqual(backedUp);
  expect(stuck({ waitingFor: "capacity", label: "quietrobot-ultra" })).toBeUndefined();
  expect(stuck({ waitingFor: "retrying" })).toBeUndefined();
  expect(stuck({})).toBeUndefined();
});

test("leaves jobs without a run out of the ones it counts", () => {
  expect(limitsFor({ jobs: [job({ done: true }), job({ runId: null })] }).seen).toEqual([
    { runId: 1, label: LABEL, seenAt: NOW - 5 * 60_000, done: true },
  ]);
});

test("without a reading, it's one job unless an outage hides a plan that ran more", () => {
  const one = { rooms: [{ unit: "jobs", limit: 1, assumed: true }] };
  expect(quietrobot.withoutAccount!("not_connected", null)).toEqual(one);
  expect(quietrobot.withoutAccount!("token_rejected", "pro")).toEqual(one);
  expect(quietrobot.withoutAccount!("read_failed", null)).toEqual(one);
  expect(quietrobot.withoutAccount!("read_failed", "free")).toEqual(one);
  expect(quietrobot.withoutAccount!("read_failed", "pro")).toEqual({});
});

describe("readAccount", () => {
  let usage: () => Response;
  let jobs: () => Response;
  const read = () =>
    quietrobot.readAccount(
      limitsContext(async (input) => {
        const path = new URL(String(input)).pathname.replace("/api/v1", "");
        if (path === "/usage") return usage();
        if (path === "/github-runners/setup")
          return json({ credit: { ready: true, status: "none" } });
        return path === "/github-runners/jobs" ? jobs() : json({ pools: [] });
      }),
    );
  beforeEach(() => {
    usage = () => json({ plan: { id: "free" }, limits: { concurrent: 1 } });
    jobs = () => json({ jobs: [] });
  });

  test("reads the plan, credit, connections and jobs", async () => {
    expect(await read()).toEqual(account({ pools: [] }));
  });

  test("does without the jobs, but not without the plan", async () => {
    jobs = () => json({}, 500);
    expect(await read()).toMatchObject({ limit: 1, creditReady: true, jobs: null });
    usage = () => json({}, 500);
    await expect(read()).rejects.not.toThrow(ProviderAuthError);
    usage = () => json({ error: { code: "unauthorized" } }, 401);
    await expect(read()).rejects.toThrow(ProviderAuthError);
  });
});
