import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import {
  buildRouteDecisionHours,
  decisionGroupsQuery,
  HOURS_PER_RUN,
  moveReason,
  SETTLE_MS,
} from "./route-decision-hours.ts";

const hours = schema.routeDecisionHour;
const HOUR = Date.parse("2026-12-20T09:00:00Z");
// The 15-minute cron's first run after 09:00 to 10:00 has settled.
const NOW = HOUR + HOUR_MS + 15 * 60_000;

let env: Env;
let db: Db;
let runIds = 0;

beforeEach(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
});

const newWorkspace = async (slug: string) => {
  const { cookie } = await testing.signIn(env);
  return (await testing.createWorkspace(env, cookie, slug, slug)).workspace.id;
};

function decide(
  workspaceId: string,
  createdAt: number,
  row: Partial<typeof schema.routeDecision.$inferInsert> = {},
) {
  runIds += 1;
  return db.insert(schema.routeDecision).values({
    workspaceId,
    repositoryId: 1,
    runId: runIds,
    runAttempt: 1,
    step: "machine",
    runner: "rr-abc",
    skipped: [],
    notInOrder: [],
    machine: [],
    github: [],
    createdAt: new Date(createdAt),
    ...row,
  });
}

const rowsOf = async (workspaceId: string) =>
  (await db.select().from(hours).where(eq(hours.workspaceId, workspaceId)))
    .map((row) => [
      (row.hour.getTime() - HOUR) / HOUR_MS,
      row.step,
      row.outcome,
      row.reason,
      row.decisions,
    ])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

const built = async () => {
  const [row] = await db.select().from(schema.routeDecisionHourState);
  return row && [row.builtFrom.getTime(), row.builtThrough.getTime()];
};

describe("moveReason", () => {
  test("moves on only for skips that change from run to run", () => {
    expect(moveReason([{ reason: "not_configured" }, { reason: "public_repo" }])).toBeNull();
    expect(moveReason([{ reason: "not_configured" }, { reason: "machine_full" }])).toBe("machines");
    expect(moveReason([{ reason: "spend_limit" }, { reason: "provider_unhealthy" }])).toBe("limit");
  });

  test("a step that took the run as a last resort, and the ones after it, didn't move it on", () => {
    const last = { reason: "provider_unhealthy", lastResort: true };
    expect(moveReason([last, { reason: "spend_limit" }])).toBeNull();
    expect(moveReason([{ reason: "spend_limit" }, last])).toBe("limit");
  });
});

describe("buildRouteDecisionHours", () => {
  test("counts each workspace's decisions by hour, step, outcome and reason", async () => {
    const a = await newWorkspace("hours-a");
    const b = await newWorkspace("hours-b");
    const github = { step: "github", runner: "ubuntu-latest" };
    await decide(a, HOUR);
    await decide(a, HOUR + HOUR_MS - 1);
    // Different walks with the same reason share a row.
    await decide(a, HOUR + 1, { ...github, skipped: [{ key: "machine", reason: "machine_full" }] });
    await decide(a, HOUR + 2, { ...github, skipped: [{ key: "machine", reason: "no_machine" }] });
    await decide(a, HOUR + 3, {
      ...github,
      skipped: [{ key: "machine", reason: "not_configured" }],
    });
    // Waiting for a machine wins over the skips before it, and so does finding nothing.
    await decide(a, HOUR + 4, {
      waitedAt: new Date(HOUR),
      skipped: [{ key: "github", reason: "minutes_limit" }],
    });
    await decide(a, HOUR + 5, {
      step: null,
      runner: null,
      skipped: [{ key: "github", reason: "minutes_limit" }],
    });
    await decide(a, HOUR - 1);
    await decide(b, HOUR);
    // The hour that hasn't ended.
    await decide(b, HOUR + HOUR_MS);

    await buildRouteDecisionHours(db, NOW);
    expect(await rowsOf(a)).toEqual([
      [-1, "machine", "first", "", 1],
      [0, "", "failed", "", 1],
      [0, "github", "first", "", 1],
      [0, "github", "movedOn", "machines", 2],
      [0, "machine", "first", "", 2],
      [0, "machine", "waited", "", 1],
    ]);
    expect(await rowsOf(b)).toEqual([[0, "machine", "first", "", 1]]);
  });

  test("waits for an hour to settle, then builds only the hours since", async () => {
    const id = await newWorkspace("hours-settle");
    await decide(id, HOUR + 1);
    await buildRouteDecisionHours(db, HOUR + HOUR_MS + SETTLE_MS - 1);
    expect(await rowsOf(id)).toEqual([]);
    expect((await built())?.[1]).toBe(HOUR);

    await buildRouteDecisionHours(db, HOUR + HOUR_MS + SETTLE_MS);
    expect(await rowsOf(id)).toEqual([[0, "machine", "first", "", 1]]);
    expect((await built())?.[1]).toBe(HOUR + HOUR_MS);
  });

  test("fills the history newest first, a day's hours a run, as far as decisions are kept", async () => {
    const id = await newWorkspace("hours-history");
    await decide(id, HOUR - 30 * HOUR_MS);
    expect(await buildRouteDecisionHours(db, NOW)).toBe(HOURS_PER_RUN);
    expect(await built()).toEqual([HOUR + HOUR_MS - HOURS_PER_RUN * HOUR_MS, HOUR + HOUR_MS]);
    expect(await rowsOf(id)).toEqual([]);
    await buildRouteDecisionHours(db, NOW);
    expect(await rowsOf(id)).toEqual([[-30, "machine", "first", "", 1]]);

    // Every hour is built once: the runs that follow stop at the oldest day still kept whole.
    let runs = 2;
    while (await buildRouteDecisionHours(db, NOW)) runs += 1;
    const [from, through] = (await built())!;
    expect(from).toBe(Date.parse("2026-09-22T00:00:00Z"));
    expect(runs).toBe(Math.ceil((through! - from!) / (HOURS_PER_RUN * HOUR_MS)));
  });

  test("catches up on the hours missed before going further back", async () => {
    await buildRouteDecisionHours(db, NOW);
    const [from] = (await built())!;
    await buildRouteDecisionHours(db, NOW + 2 * DAY_MS);
    expect(await built()).toEqual([from, HOUR + HOUR_MS + DAY_MS]);
    await buildRouteDecisionHours(db, NOW + 2 * DAY_MS);
    expect(await built()).toEqual([from, HOUR + HOUR_MS + 2 * DAY_MS]);
  });

  test("building an hour again replaces its rows", async () => {
    const id = await newWorkspace("hours-twice");
    await decide(id, HOUR + 1);
    await decide(id, HOUR + 2, { step: "github", runner: "ubuntu-latest" });
    await buildRouteDecisionHours(db, NOW);
    const rows = await rowsOf(id);
    // As a run that started before another finished reads it.
    await db.update(schema.routeDecisionHourState).set({ builtThrough: new Date(HOUR) });
    await buildRouteDecisionHours(db, NOW);
    expect(await rowsOf(id)).toEqual(rows);
  });

  test.skipIf(testing.onPostgres)("reads an hour from route_decision_created_idx", async () => {
    const plan = await db.all<{ detail: string }>(
      sql`explain query plan ${decisionGroupsQuery(HOUR, HOUR + HOUR_MS)}`,
    );
    expect(plan.map((row) => row.detail).join("\n")).toContain(
      "USING INDEX route_decision_created_idx (created_at>? AND created_at<?)",
    );
  });

  test("does nothing until its migration has run", async () => {
    await env.DB.exec("drop table route_decision_hour_state");
    expect(await buildRouteDecisionHours(db, NOW)).toBe(0);
  });
});
