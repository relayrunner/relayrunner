import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  reportWaitingRelays,
  sweepPicks,
  sweepTargets,
  UNCLAIMED_RELAYS_KEY,
} from "./pick-sweep.ts";
import { alertLine, takeHealthAlerts } from "../operator/health-issues.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const DAY = 24 * 60 * 60_000;

test.skipIf(testing.onPostgres)("both rescue sweeps search only queued jobs", async () => {
  const empty = await testing.createTestEnv();
  const prepare = vi.spyOn(empty.DB, "prepare");
  const calls = prepare.mock.calls;
  try {
    await sweepPicks(empty);
  } finally {
    prepare.mockRestore();
  }

  const queries = calls
    .map(([query]) => query)
    .filter((query) => query.includes("workflow_job") && query.includes("status"));
  expect(queries).toHaveLength(2);
  for (const query of queries) {
    const plan = await empty.DB.prepare(`explain query plan ${query}`)
      .bind(...(query.match(/\?/g) ?? []).map(() => 1))
      .all<{ detail: string }>();
    expect(plan.results.map(({ detail }) => detail)).toContainEqual(
      expect.stringContaining("workflow_job_queued_idx"),
    );
  }
});

test("rescues a stuck relay unless its installation is suspended or uninstalled", async () => {
  const own = await testing.createTestEnv();
  const db = createDb(own.DB);
  const now = Date.now();
  await db.insert(schema.githubInstallation).values([
    { id: 9401, accountId: 9401, accountLogin: "acme", accountType: "Organization" },
    {
      id: 9402,
      accountId: 9402,
      accountLogin: "paused",
      accountType: "Organization",
      suspendedAt: new Date(now),
    },
  ]);
  const relay = (id: number, installationId: number) => ({
    id,
    installationId,
    repositoryId: id,
    repositoryFullName: `org/${id}`,
    runId: id,
    runAttempt: 1,
    kind: "pick" as const,
    name: "relay",
    labels: ["relayrunner"],
    headSha: "abc",
    status: "queued",
    githubCreatedAt: new Date(now - 60 * 60_000),
  });
  await db.insert(schema.workflowJob).values([relay(940_001, 9401), relay(940_002, 9402)]);
  const rescued: string[] = [];
  const PICK_RUNNER = {
    getByName: (name: string) => ({
      rescue: async () => {
        rescued.push(name);
        return "rescued";
      },
    }),
  };

  await sweepPicks({ ...own, PICK_RUNNER } as unknown as Env, now);

  expect(rescued).toEqual(["940001"]);
});

describe("sweepTargets", () => {
  test("sweeps each org, and only repos with a relay in the last day", async () => {
    const db = createDb(env.DB);
    const now = Date.now();
    await db.insert(schema.githubInstallation).values([
      { id: 9301, accountId: 9301, accountLogin: "acme", accountType: "Organization" },
      { id: 9302, accountId: 9302, accountLogin: "atticoos", accountType: "User" },
      {
        id: 9303,
        accountId: 9303,
        accountLogin: "paused",
        accountType: "User",
        suspendedAt: new Date(now),
      },
    ]);
    let id = 930_000;
    const job = (installationId: number, repo: string, kind: "pick" | "job", ageMs: number) => ({
      id: ++id,
      installationId,
      repositoryId: id,
      repositoryFullName: repo,
      runId: id,
      runAttempt: 1,
      kind,
      name: "relay",
      labels: ["relayrunner"],
      headSha: "abc",
      status: "completed",
      githubCreatedAt: new Date(now - ageMs),
    });
    await db.insert(schema.workflowJob).values([
      // Two relays on one repo: swept once.
      job(9302, "atticoos/app", "pick", 60_000),
      job(9302, "atticoos/app", "pick", 2 * 60_000),
      // Too old to have a pick runner left.
      job(9302, "atticoos/old", "pick", 2 * DAY),
      // Not a relay, so no pick runner registered there.
      job(9302, "atticoos/other", "job", 60_000),
      // A suspended installation isn't swept.
      job(9303, "paused/app", "pick", 60_000),
      // An org's relay adds its repo too: pick runners register there first.
      job(9301, "acme/web", "pick", 60_000),
    ]);

    const targets = (await sweepTargets(db, now)).filter((target) =>
      [9301, 9302, 9303].includes(target.installationId),
    );
    expect(targets).toHaveLength(3);
    expect(targets).toEqual(
      expect.arrayContaining([
        { installationId: 9301, scope: { kind: "org", org: "acme" } },
        { installationId: 9302, scope: { kind: "repo", repo: "atticoos/app" } },
        { installationId: 9301, scope: { kind: "repo", repo: "acme/web" } },
      ]),
    );
  });
});

describe("reportWaitingRelays", () => {
  test("alerts once two sweeps in a row find relays still unclaimed, and clears when none are", async () => {
    const db = createDb(env.DB);
    const now = Date.UTC(2026, 10, 27, 18, 30);
    const MIN = 60_000;
    const relay = (installationId: number, waitedMin: number) => ({
      installationId,
      queuedAt: new Date(now - waitedMin * MIN),
    });
    // Blocked relays (a runner group that leaves the repo out) and ones GitHub already started or
    // dropped (settled) never count.
    const sweep = (at: number) =>
      reportWaitingRelays(
        db,
        [
          { job: relay(1, 7), result: "active" },
          { job: relay(2, 22), result: "rescued" },
          { job: relay(3, 600), result: "blocked" },
          { job: relay(4, 40), result: "settled" },
        ],
        at,
      );
    await sweep(now);
    expect(await takeHealthAlerts(db, new Date(now))).toEqual([]);
    await sweep(now + 15 * MIN);
    const [alert] = await takeHealthAlerts(db, new Date(now + 15 * MIN));
    expect(alert).toMatchObject({ key: UNCLAIMED_RELAYS_KEY, kind: "relays", state: "failing" });
    expect(alertLine(alert!, undefined, new Date(now + 15 * MIN))).toBe(
      "Relay jobs have been stuck for 15 minutes: 2 relay jobs in 2 installations unclaimed for over 5 minutes (oldest 37 minutes). Their workflow runs can't start until a runner claims them. GitHub may not be handing out jobs, so check https://www.githubstatus.com first. If it shows no problem, look in the API Worker's logs. We keep trying every 15 minutes.",
    );
    // Only blocked relays left: nothing waiting, so it clears.
    await reportWaitingRelays(db, [{ job: relay(3, 630), result: "blocked" }], now + 30 * MIN);
    const [cleared] = await takeHealthAlerts(db, new Date(now + 30 * MIN));
    expect(cleared).toMatchObject({ key: UNCLAIMED_RELAYS_KEY, state: "cleared" });
    expect(alertLine(cleared!)).toBe("Relay jobs are being claimed again, after 30 minutes stuck.");
  });
});
