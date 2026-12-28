import { type SQL, sql } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { buildRouteDecisionHours } from "../ingest/route-decision-hours.ts";
import { routedJobs } from "../operator/admin-adoption.ts";
import { routingHealth } from "../operator/admin-routing.ts";
import { collectDigest, digestContext } from "../operator/operator-digest.ts";
import { outsizedWorkspaces } from "../operator/outsized-workspaces.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import {
  type DecisionCount,
  hoursQuery,
  rawStretches,
  readDecisions,
  stepCountsQuery,
  stretchesQuery,
} from "./route-decision-read.ts";
import { routeOutcomes } from "./route-outcomes.ts";

const NOON = Date.parse("2026-12-20T12:00:00Z");
const HALF = HOUR_MS / 2;

describe("rawStretches", () => {
  const window = { from: NOON - 2 * DAY_MS, to: NOON + HALF };
  const days = { origin: window.from, bucketMs: DAY_MS };
  // Hours from noon.
  const at = (stretches: [number, number][]) =>
    stretches.map((stretch) => stretch.map((ms) => (ms - NOON) / HOUR_MS));

  test("only the hours not built yet, when bars start on the hour", () => {
    const built = { from: NOON - 30 * DAY_MS, to: NOON - HOUR_MS };
    expect(at(rawStretches(window, days, built))).toEqual([[-1, 0.5]]);
  });

  test("a day at a time before the history is filled", () => {
    expect(at(rawStretches(window, days, null))).toEqual([
      [-48, -24],
      [-24, 0],
      [0, 0.5],
    ]);
    const built = { from: NOON - 30 * HOUR_MS, to: NOON };
    expect(at(rawStretches(window, days, built))).toEqual([
      [-48, -30],
      [0, 0.5],
    ]);
  });

  test("the hours a bar starts inside, in a time zone on the half hour", () => {
    const from = window.from + HALF;
    const built = { from: NOON - 30 * DAY_MS, to: NOON };
    expect(at(rawStretches({ ...window, from }, { ...days, origin: from }, built))).toEqual([
      [-47.5, -47],
      [-24, -23],
      [0, 0.5],
    ]);
  });
});

describe("readDecisions", () => {
  let env: Env;
  let db: Db;
  let workspaceId: string;

  beforeEach(async () => {
    env = await testing.createTestEnv();
    db = createDb(env.DB);
    const { cookie } = await testing.signIn(env);
    ({ id: workspaceId } = (
      await testing.createWorkspace(env, cookie, "Reads", "decision-reads")
    ).workspace);
    const { workspace: other } = await testing.createWorkspace(env, cookie, "Other", "reads-other");
    // A decision every 7 minutes for three days, of every outcome, in two workspaces.
    const skip = (reason: string) => [{ key: "machine", reason }];
    const kinds = [
      { step: "machine", skipped: [] },
      { step: "github", skipped: skip("machine_full") },
      { step: "machine", skipped: [], waitedAt: new Date(NOON) },
      { step: null, skipped: skip("no_machine") },
      { step: "depot", skipped: skip("spend_limit") },
    ];
    const rows = Array.from({ length: 617 }, (_, i) => ({
      workspaceId: i % 3 ? workspaceId : other.id,
      repositoryId: 1,
      runId: i,
      runAttempt: 1,
      runner: null,
      notInOrder: [],
      machine: [],
      github: [],
      createdAt: new Date(NOON - i * 7 * 60_000),
      ...kinds[i % kinds.length]!,
    }));
    for (let i = 0; i < rows.length; i += 5)
      await db.insert(schema.routeDecision).values(rows.slice(i, i + 5));
  });

  const summed = (rows: DecisionCount[]) => {
    const sums: Record<string, number> = {};
    for (const { jobs, ...key } of rows) {
      const id = JSON.stringify([key.workspaceId, key.bucket, key.step, key.outcome, key.reason]);
      sums[id] = (sums[id] ?? 0) + jobs;
    }
    return sums;
  };

  test("counts the same from the summary as from every decision, wherever bars start", async () => {
    const windows = [0, HALF, HOUR_MS / 4, 12_345].flatMap((offset) =>
      [HOUR_MS, DAY_MS].map((bucketMs) => {
        const origin = NOON - 2 * DAY_MS + offset;
        return [
          { from: origin, to: NOON - 60_000 },
          { origin, bucketMs },
        ] as const;
      }),
    );
    const read = async () => {
      const answers = [];
      for (const [window, buckets] of windows)
        for (const id of [workspaceId, undefined])
          answers.push(summed(await readDecisions(db, window, buckets, id)));
      return answers;
    };
    const raw = await read();
    expect(Object.values(raw[1]!).reduce((sum, jobs) => sum + jobs, 0)).toBe(411);
    // Part of the window filled, then all of it.
    await buildRouteDecisionHours(db, NOON);
    expect(await read()).toEqual(raw);
    await buildRouteDecisionHours(db, NOON);
    await buildRouteDecisionHours(db, NOON);
    expect(await read()).toEqual(raw);

    // Built hours are answered by the summary alone.
    await db.delete(schema.routeDecision).where(sql`created_at < ${NOON - 2 * HOUR_MS}`);
    const [window, buckets] = windows[1]!;
    expect(summed(await readDecisions(db, window, buckets))).toEqual(raw[3]);
  });

  test("every report is complete however much is built, and while it's being built", async () => {
    // Enough on one day for the outsized workspaces' floor.
    await db.run(sql`
      insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, runner,
        skipped, not_in_order, machine, github, hosted, created_at)
      select ${workspaceId}, 2, cast(value as bigint), 1, 'github', 'ubuntu-latest', '[]', '[]', '[]', '[]', '{}',
        ${NOON - DAY_MS} + cast(value as bigint) * 30000
      from json_each(${JSON.stringify(Array.from({ length: 2500 }, (_, i) => i))})`);
    const now = new Date(NOON);
    const context = await digestContext(db);
    const reports = async (from: Db) => ({
      outcomes: await routeOutcomes(from, workspaceId, { from: NOON - 2.5 * DAY_MS, to: NOON }),
      routing: await routingHealth(from, "7d", { now }),
      digest: await collectDigest(from, { since: new Date(NOON - DAY_MS), until: now }, context),
      workspaces: await routedJobs(from, "7d", NOON),
      outsized: await outsizedWorkspaces(from, now),
    });
    const raw = await reports(db);
    expect(raw.outcomes.runs).toBeGreaterThan(2500);
    expect(raw.outsized).toHaveLength(1);

    // An hour whose write fails part way leaves nothing behind, and stays unbuilt.
    const stuck = NOON - 5 * HOUR_MS;
    await env.DB.exec(
      testing.onPostgres
        ? `alter table route_decision_hour_state add constraint stuck check (built_from <> ${stuck})`
        : `create trigger stuck before insert on route_decision_hour_state when new.built_from = ${stuck} begin select raise(abort, 'stuck'); end`,
    );
    await expect(buildRouteDecisionHours(db, NOON)).rejects.toThrow();
    const hours = schema.routeDecisionHour;
    expect(await db.$count(hours, sql`${hours.hour} > ${stuck}`)).toBeGreaterThan(0);
    expect(await db.$count(hours, sql`${hours.hour} <= ${stuck}`)).toBe(0);
    expect(await reports(db)).toEqual(raw);
    await env.DB.exec(
      testing.onPostgres
        ? "alter table route_decision_hour_state drop constraint stuck"
        : "drop trigger stuck",
    );

    // More hours are built between a report's reads.
    let built = 0;
    const building: Db = Object.assign(Object.create(db) as Db, {
      all: async (query: SQL) => {
        built += await buildRouteDecisionHours(db, NOON);
        return db.all(query);
      },
    });
    expect(
      await routeOutcomes(building, workspaceId, { from: NOON - 2.5 * DAY_MS, to: NOON }),
    ).toEqual(raw.outcomes);
    expect(built).toBeGreaterThan(0);
    expect(await reports(building)).toEqual(raw);
  });

  test("reads the decisions until the summary's migration has run", async () => {
    await env.DB.exec("drop table route_decision_hour_state");
    const window = { from: NOON - DAY_MS, to: NOON };
    const rows = await readDecisions(db, window, { origin: window.from, bucketMs: DAY_MS });
    expect(rows.length).toBeGreaterThan(0);
  });

  test.skipIf(testing.onPostgres)(
    "seeks an index for each part, whatever the tables' statistics say",
    async () => {
      const plan = async (query: SQL) =>
        (await db.all<{ detail: string }>(sql`explain query plan ${query}`))
          .map((row) => row.detail)
          .join("\n");
      const window = { from: NOON - DAY_MS, to: NOON };
      const bars = { origin: window.from, bucketMs: DAY_MS };
      const stretches: [number, number][] = [[window.from, window.to]];
      const check = async () => {
        expect(await plan(stretchesQuery(stretches, bars))).toContain(
          "route_decision USING INDEX route_decision_created_idx (created_at>? AND created_at<?)",
        );
        expect(await plan(stretchesQuery(stretches, bars, workspaceId))).toContain(
          "route_decision USING INDEX route_decision_workspace_idx (workspace_id=? AND created_at>? AND created_at<?)",
        );
        expect(await plan(stepCountsQuery(window, bars, workspaceId))).toContain(
          "route_decision USING INDEX route_decision_workspace_idx (workspace_id=? AND created_at>? AND created_at<?)",
        );
        expect(await plan(hoursQuery(window, bars))).toContain(
          "route_decision_hour USING INDEX route_decision_hour_hour_idx (hour>? AND hour<?)",
        );
        expect(await plan(hoursQuery(window, bars, workspaceId))).toContain(
          "route_decision_hour USING INDEX sqlite_autoindex_route_decision_hour_1 (workspace_id=? AND hour>? AND hour<?)",
        );
      };
      await check();
      await env.DB.exec("analyze");
      await check();
    },
  );
});
