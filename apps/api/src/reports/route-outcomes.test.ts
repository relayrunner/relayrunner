import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { buildRouteDecisionHours } from "../ingest/route-decision-hours.ts";
import { routeOutcomes } from "./route-outcomes.ts";
import { DAILY_READ_ROWS } from "./day-reads.ts";
import * as testing from "../testing.ts";
import { DAY_MS } from "../time.ts";

let env: Env;

beforeEach(async () => {
  env = await testing.createTestEnv();
});

const DAY = DAY_MS;
let runIds = 70_000;

type Decision = typeof schema.routeDecision.$inferInsert;

function decision(workspaceId: string, createdAt: number, row: Partial<Decision> = {}): Decision {
  runIds += 1;
  return {
    workspaceId,
    repositoryId: 1,
    runId: runIds,
    runAttempt: 1,
    step: "machine",
    runner: "rr-abc",
    skipped: [],
    notInOrder: [],
    machine: ["macos"],
    github: ["ubuntu-latest"],
    createdAt: new Date(createdAt),
    ...row,
  };
}

describe("route outcomes", () => {
  test("counts each run's outcome a day at a time", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Outcomes", "outcomes");
    const db = createDb(env.DB);
    // Three UTC days back, so the API's window still reaches it.
    const origin = Math.floor(Date.now() / DAY) * DAY - 3 * DAY;
    const id = workspace.id;
    await db.insert(schema.routeDecision).values([
      decision(id, origin + 3_600_000),
      decision(id, origin + 7_200_000, {
        step: "github",
        runner: "ubuntu-latest",
        skipped: [{ key: "machine", reason: "machine_full" }],
      }),
      decision(id, origin + DAY + 3_600_000, {
        step: "github",
        runner: "ubuntu-latest",
        skipped: [{ key: "machine", reason: "not_configured" }],
      }),
      decision(id, origin + DAY + 7_200_000, { waitedAt: new Date(origin + DAY + 7_200_000) }),
      decision(id, origin + 2 * DAY + 3_600_000, {
        step: null,
        runner: null,
        skipped: [{ key: "github", reason: "minutes_limit" }],
        reason: "nothing fits",
      }),
      decision(id, origin + 2 * DAY + 7_200_000, {
        step: "blacksmith",
        runner: "blacksmith-4vcpu-ubuntu-2404",
        skipped: [{ key: "github", reason: "minutes_runway" }],
      }),
      // Before the window.
      decision(id, origin - 3_600_000),
    ]);

    const body = await routeOutcomes(db, id, { from: origin, to: origin + 2.5 * DAY });
    expect(body).toMatchObject({ runs: 6, first: 2, movedOn: 2, waited: 1, failed: 1 });
    expect(body.reasons).toEqual([
      { reason: "machines", count: 1 },
      { reason: "limit", count: 1 },
    ]);
    expect(body.buckets.map(({ start, ...counts }) => [start - origin, counts])).toEqual([
      [0, { first: 1, movedOn: 1, waited: 0, failed: 0 }],
      [DAY, { first: 1, movedOn: 0, waited: 1, failed: 0 }],
      [2 * DAY, { first: 0, movedOn: 1, waited: 0, failed: 1 }],
    ]);

    // Over the API, as a member reads it.
    const res = await testing.call(
      env,
      `/workspaces/${id}/route-outcomes?from=${origin}&to=${origin + 2.5 * DAY}&origin=${origin}`,
      cookie,
    );
    expect(res.status).toBe(200);
    const answer = await res.json();
    expect(answer).toMatchObject({ runs: 6, bucketMs: DAY });

    // The same answer once the days are summed, and none for someone outside the workspace.
    const path = `/workspaces/${id}/route-outcomes?from=${origin}&to=${origin + 2.5 * DAY}&origin=${origin}`;
    for (let run = 0; run < 4; run += 1) await buildRouteDecisionHours(db);
    await db.delete(schema.routeDecision).where(eq(schema.routeDecision.workspaceId, id));
    expect(await (await testing.call(env, path, cookie)).json()).toEqual(answer);
    const stranger = await testing.signIn(env);
    expect((await testing.call(env, path, stranger.cookie)).ok).toBe(false);
  });

  test("reads a busy window by the reader's days, into day or week bars", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Busy", "outcomes-busy");
    const db = createDb(env.DB);
    // Midnight in New York (UTC-5), nine days back.
    const origin = Math.floor(Date.now() / DAY) * DAY - 9 * DAY + 5 * 3_600_000;
    await db
      .insert(schema.routeDecision)
      .values([
        decision(workspace.id, origin + DAY - 1, { waitedAt: new Date(origin) }),
        decision(workspace.id, origin + DAY),
        decision(workspace.id, origin + 7 * DAY, { step: null, runner: null }),
      ]);
    await db.run(sql`
      insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, runner,
        skipped, not_in_order, machine, github, hosted, created_at)
      select ${workspace.id}, 2, cast(value as bigint), 1, 'github', 'ubuntu-latest',
        '[{"key":"machine","reason":"machine_full"}]', '[]', '[]', '[]', '{}', ${origin + 2 * DAY}
      from json_each(${JSON.stringify(Array.from({ length: DAILY_READ_ROWS }, (_, i) => i))})`);

    const window = { from: origin, to: origin + 8 * DAY };
    const bars = async (bucketMs: number) => {
      const body = await routeOutcomes(db, workspace.id, window, { bucketMs, origin });
      expect(body).toMatchObject({ first: 1, movedOn: DAILY_READ_ROWS, waited: 1, failed: 1 });
      expect(body.reasons).toEqual([{ reason: "machines", count: DAILY_READ_ROWS }]);
      return body.buckets.map((bar) => [bar.first, bar.movedOn, bar.waited, bar.failed]);
    };
    const none = [0, 0, 0, 0];
    expect(await bars(DAY)).toEqual([
      [0, 0, 1, 0],
      [1, 0, 0, 0],
      [0, DAILY_READ_ROWS, 0, 0],
      none,
      none,
      none,
      none,
      [0, 0, 0, 1],
    ]);
    expect(await bars(7 * DAY)).toEqual([
      [1, DAILY_READ_ROWS, 1, 0],
      [0, 0, 0, 1],
    ]);
  });
});
