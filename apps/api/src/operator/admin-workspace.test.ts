import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { buildRouteDecisionHours } from "../ingest/route-decision-hours.ts";
import { workspaceJobs } from "./admin-workspace.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";

let env: Env;

beforeEach(async () => {
  env = await testing.createTestEnv();
});

let runIds = 90_000;

function decision(workspaceId: string, createdAt: number, step: string | null) {
  runIds += 1;
  return {
    workspaceId,
    repositoryId: 1,
    runId: runIds,
    runAttempt: 1,
    step,
    runner: step ? "rr-abc" : null,
    skipped: [],
    notInOrder: [],
    machine: [],
    github: [],
    createdAt: new Date(createdAt),
  };
}

describe("workspace jobs", () => {
  test("combines saved outcomes and live decisions in the same bar", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Hours", "hours");
    const db = createDb(env.DB);
    const now = Math.floor(Date.now() / DAY_MS) * DAY_MS + 11 * HOUR_MS;
    const at = now - 90 * 60_000;
    const id = workspace.id;
    await db
      .insert(schema.routeDecision)
      .values([
        decision(id, at, "machine"),
        { ...decision(id, at, "machine"), waitedAt: new Date(at - 1000) },
        decision(id, at, null),
        decision(id, now - 1, "machine"),
      ]);
    const query = { range: "7d" } as const;
    const counts = vi.spyOn(db, "all");
    const raw = await workspaceJobs(db, id, query, now);
    expect(counts).toHaveBeenCalledTimes(1);
    expect(raw.buckets.at(-1)).toMatchObject({
      routed: 3,
      notRouted: 1,
      providers: { machine: 3 },
    });
    await buildRouteDecisionHours(db, now);
    counts.mockClear();
    expect(await workspaceJobs(db, id, query, now)).toEqual(raw);
    expect(counts).toHaveBeenCalledTimes(1);
    counts.mockRestore();
  });

  test("keeps workspace and bar boundaries as coverage grows, including ties", async () => {
    const { cookie } = await testing.signIn(env);
    const {
      workspace: { id },
    } = await testing.createWorkspace(env, cookie, "Chart", "chart");
    const { workspace: other } = await testing.createWorkspace(env, cookie, "Other", "other");
    const db = createDb(env.DB);
    const now = Date.UTC(2026, 11, 20, 12, 45);
    const start = now - 7 * DAY_MS;
    await db
      .insert(schema.routeDecision)
      .values([
        decision(id, start - 1, "outside"),
        decision(id, start, "machine"),
        decision(id, now - 6 * HOUR_MS - 1, "github"),
        decision(id, now - 6 * HOUR_MS, null),
        decision(id, now - 2 * HOUR_MS, "blacksmith"),
      ]);
    await db
      .insert(schema.routeDecision)
      .values([
        decision(id, now, "outside"),
        decision(other.id, now - 2 * HOUR_MS, "other"),
        decision(other.id, now - 1, "other"),
      ]);
    const query = { range: "7d", origin: start } as const;
    const raw = await workspaceJobs(db, id, query, now);
    expect(raw.providers.map(({ provider }) => provider)).toEqual([
      "blacksmith",
      "github",
      "machine",
    ]);
    expect(raw.totals).toEqual({ routed: 3, notRouted: 1 });
    expect(raw.buckets.slice(-3)).toMatchObject([
      { providers: { github: 1 } },
      { notRouted: 1 },
      { providers: { blacksmith: 1 } },
    ]);
    // The aligned chart has partial hours at both ends and a growing range of whole hours.
    const aligned = { range: "7d" } as const;
    const expected = await workspaceJobs(db, id, aligned, now);
    for (let pass = 0; pass < 8; pass++) {
      await buildRouteDecisionHours(db, now);
      expect(await workspaceJobs(db, id, aligned, now)).toEqual(expected);
    }
    expect(await workspaceJobs(db, id, query, now)).toEqual(raw);
    expect((await workspaceJobs(db, "", query, now)).totals).toEqual({ routed: 0, notRouted: 0 });
  });

  test("splits routed jobs by provider, a bar at a time", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Split", "split");
    const db = createDb(env.DB);
    const now = Math.floor(Date.now() / DAY_MS) * DAY_MS + 12 * HOUR_MS;
    const id = workspace.id;
    await db
      .insert(schema.routeDecision)
      .values([
        decision(id, now - 3 * DAY_MS, "machine"),
        decision(id, now - 3 * DAY_MS, "machine"),
        decision(id, now - 3 * DAY_MS, "blacksmith"),
        decision(id, now - 3 * DAY_MS, null),
        decision(id, now - HOUR_MS, "github"),
        decision(id, now - HOUR_MS, "machine"),
      ]);

    const jobs = await workspaceJobs(db, id, { range: "30d" }, now);
    expect(jobs.totals).toEqual({ routed: 5, notRouted: 1 });
    expect(jobs.providers).toEqual([
      { provider: "machine", jobs: 3 },
      { provider: "blacksmith", jobs: 1 },
      { provider: "github", jobs: 1 },
    ]);
    const busy = jobs.buckets.filter((b) => b.routed + b.notRouted > 0);
    expect(
      busy.map(({ routed, notRouted, providers }) => ({ routed, notRouted, providers })),
    ).toEqual([
      { routed: 3, notRouted: 1, providers: { machine: 2, blacksmith: 1 } },
      { routed: 2, notRouted: 0, providers: { github: 1, machine: 1 } },
    ]);
  });
});
