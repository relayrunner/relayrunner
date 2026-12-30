import { beforeAll, describe, expect, test } from "vitest";
import { usageLimitOutcome } from "../alerts/usage-issues.ts";
import { createDb, type Db, schema } from "../db/index.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { listProblems, openProblems, problemCode, summarizeProblems } from "./problems.ts";

const now = new Date(Date.UTC(2026, 11, 13, 12));
let db: Db;
let acme: { id: string; name: string };
let globex: { id: string; name: string };

async function issue(key: string, kind: string, error: string, ageMs: number, failures = 9) {
  const at = new Date(now.getTime() - ageMs);
  await db.insert(schema.healthIssue).values({ key, kind, error, failures, firstFailedAt: at });
}

beforeAll(async () => {
  const env = await testing.createTestEnv();
  db = createDb(env.DB);
  const { cookie, user } = await testing.signIn(env);
  const first = await testing.createWorkspace(env, cookie, "Acme", "acme");
  const second = await testing.createWorkspace(env, first.cookie, "Globex", "globex");
  acme = { id: first.workspace.id, name: "Acme" };
  globex = { id: second.workspace.id, name: "Globex" };
  await db.insert(schema.machine).values(
    ["m1", "m2", "m3"].map((id) => ({
      id,
      workspaceId: acme.id,
      userId: user.id,
      name: `box-${id}`,
      os: "linux" as const,
      arch: "x64" as const,
      source: "github" as const,
    })),
  );
  await issue(`offline:${acme.id}:m1`, "offline", "offline", 2 * HOUR_MS);
  await issue(`offline:${acme.id}:m2`, "offline", "offline", 9 * DAY_MS);
  await issue(`removed:${acme.id}:m3`, "removed", "removed on GitHub", 5 * DAY_MS);
  await issue(`long-waits:${globex.id}`, "long-waits", "machine", 2 * DAY_MS);
  await issue(
    `provider-stalled:${globex.id}:depot:depot-ubuntu-24.04`,
    "provider-stalled",
    "4",
    HOUR_MS,
  );
  await issue("cron:sync", "cron", "boom", 3 * HOUR_MS);
  await issue("cron:prune", "cron", "timeout", HOUR_MS, 1);
  await issue("task:job-rollup:123456", "task", "no such installation", 6 * DAY_MS);
  // Its machine is gone; the workspace isn't.
  await issue(`machine:${globex.id}:gone`, "machine", "its disk is full", 2 * DAY_MS + HOUR_MS);
  await issue("lost:run-history:123456", "lost", "Status 502.", 4 * DAY_MS);
  await issue("brand-new:thing", "brand-new", "broke", 2 * HOUR_MS);
  for (const [{ id }, at] of [
    [acme, now.getTime() - 2 * DAY_MS],
    [globex, now.getTime() - HOUR_MS],
  ] as const) {
    const over = usageLimitOutcome(id, { window: "minute", limit: 100 }, at);
    await issue(over.key, over.kind, String(over.error), now.getTime() - at);
  }
});

describe("open problems", () => {
  test("puts ours first, then the bad ones, and names things instead of ids", async () => {
    const problems = await openProblems(db, { now });
    expect(problems.map(({ code, owner, level }) => [code, owner, level])).toEqual([
      ["CRON_FAILING", "us", "bad"],
      ["TASK_LOST", "us", "bad"],
      // One failure isn't enough to alert anyone.
      ["CRON_FAILING", "us", "warn"],
      ["UNKNOWN_PROBLEM", "us", "warn"],
      ["TASK_FAILING", "us", "warn"],
      ["PROVIDER_NOT_STARTING_JOBS", "customer", "warn"],
      ["RELAY_LIMIT_REACHED", "customer", "warn"],
      ["RUNNER_OFFLINE", "customer", "warn"],
      ["JOBS_WAITING_LONG", "customer", "warn"],
      ["RUNNER_SKIPPED", "customer", "warn"],
      ["RUNNER_REMOVED", "customer", "warn"],
    ]);
    expect(problems[2]!.confirmed).toBe(false);
    const byCode = new Map(problems.map((problem) => [problem.code, problem]));
    expect(byCode.get("RUNNER_OFFLINE")).toMatchObject({
      workspace: acme,
      count: 2,
      since: new Date(now.getTime() - 9 * DAY_MS).toISOString(),
      latest: new Date(now.getTime() - 2 * HOUR_MS).toISOString(),
      current: true,
      message: expect.stringMatching(/^offline: box-m1.*, box-m2/),
    });
    expect(byCode.get("JOBS_WAITING_LONG")!.message).toBe(
      "jobs have waited over 30 minutes for self-hosted runners",
    );
    expect(byCode.get("PROVIDER_NOT_STARTING_JOBS")!.message).toBe(
      "depot-ubuntu-24.04 on Depot stopped starting jobs (4 in a row)",
    );
    // It may have tripped again just now, so it's never old.
    expect(byCode.get("RUNNER_SKIPPED")).toMatchObject({
      workspace: globex,
      current: true,
      message: "skipped because its disk is full: A deleted runner",
    });
    // Acme's limit was two days ago.
    expect(byCode.get("RELAY_LIMIT_REACHED")!.workspace).toEqual(globex);
  });

  test("counts what lingers for over a day instead of listing it", async () => {
    const { problems, problemsLeftOut, older } = summarizeProblems(await openProblems(db, { now }));
    expect(problems.map((problem) => problem.code)).not.toContain("RUNNER_REMOVED");
    // Jobs still wait, however long ago it started.
    expect(problems.map((problem) => problem.code)).toContain("JOBS_WAITING_LONG");
    expect(problemsLeftOut).toBe(0);
    expect(older).toEqual([
      expect.objectContaining({ code: "TASK_LOST", count: 1 }),
      // Its installation is gone.
      expect.objectContaining({ code: "TASK_FAILING", count: 1, workspaces: 0 }),
      expect.objectContaining({ code: "RUNNER_REMOVED", count: 1, workspaces: 1 }),
    ]);
  });

  test("lists by code and workspace, and says how many it left out", async () => {
    const removed = await listProblems(db, { code: "RUNNER_REMOVED", limit: 20 }, now);
    expect(removed).toMatchObject({ problems: [{ workspace: acme, current: false }], leftOut: 0 });
    const some = await listProblems(db, { workspaceId: globex.id, limit: 1 }, now);
    expect(some.problems).toHaveLength(1);
    expect(some.leftOut).toBe(3);
  });

  test("gives each broken integration its own code", () => {
    const code = (key: string) => problemCode({ key, kind: "integration" });
    expect(code("integration:provider-token:w1:depot")).toBe("PROVIDER_TOKEN_REJECTED");
    expect(code("integration:something-new:w1")).toBe("UNKNOWN_PROBLEM");
  });
});
