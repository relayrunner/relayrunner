import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { offerUpgrades, usageLimitAlerts, usageLimitOutcome } from "../alerts/usage-issues.ts";
import type { HealthAlert } from "./health-issues.ts";
import { outsizedWorkspaces } from "./outsized-workspaces.ts";
import { pingKey } from "./operator-pings.ts";
import { setUsageLimits } from "../routing/usage-limits.ts";
import { setWorkspacePlan } from "../workspace-plan.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

// A workspace that GitHub told us about `jobs` finished jobs in the hour before `at`, `routed` of
// them through relays.
async function workspace(slug: string, jobs: number, routed: number, hour: Date) {
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, slug, slug);
  await createDb(env.DB)
    .insert(schema.jobCount)
    .values({ installationId: workspace.installationId, hour, success: jobs });
  await env.DB.prepare(
    `with recursive n(i) as (select 1 union all select i + 1 from n where i < ?2)
     insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, runner, skipped, not_in_order, machine, github, hosted, created_at)
     select ?1, 1, i, 1, ?1 || i, 'github', 'ubuntu-latest', '[]', '[]', '[]', '[]', '{}', ?3 from n`,
  )
    .bind(workspace.id, routed, hour.getTime())
    .run();
  return workspace;
}

describe("outsizedWorkspaces", () => {
  test("names a workspace past a quarter of the last day's routed jobs, and no small one", async () => {
    const at = new Date(Date.UTC(2030, 0, 2, 12));
    const hour = new Date(at.getTime() - 3_600_000);
    const heavy = await workspace("outsized-heavy", 9_000, 3_000, hour);
    await workspace("outsized-light", 2_000, 1_000, hour);
    // Sends the most jobs, but routes almost none of them.
    await workspace("outsized-watching", 20_000, 9, hour);
    // Past the share, but routed over a day ago.
    await workspace("outsized-quiet", 4_000, 4_000, new Date(at.getTime() - 30 * 3_600_000));
    expect(await outsizedWorkspaces(createDb(env.DB), at)).toEqual([
      { workspaceId: heavy.id, routed: 3_000, totalRouted: 4_009, jobs: 9_000 },
    ]);
  });
});

describe("usage-limit alerts", () => {
  test("carry the limit the workspace passed to its email", () => {
    const outcome = usageLimitOutcome("w1", { window: "day", limit: 10_000 });
    const alert: HealthAlert = {
      key: outcome.key,
      kind: "usage-limit",
      state: "failing",
      reminder: false,
      failures: 1,
      since: new Date(),
      error: outcome.error as string,
    };
    expect(usageLimitAlerts([alert])).toEqual([
      {
        workspaceId: "w1",
        reminder: false,
        since: alert.since,
        problem: { kind: "usage-limited", window: "day", limit: 10_000 },
      },
    ]);
    expect(usageLimitOutcome("w1", null)).toEqual({ key: "usage-limit:w1", kind: "usage-limit" });
  });

  test("offer the paid plan only where it can be bought and would raise the limit", async () => {
    const db = createDb(env.DB);
    const { cookie, user } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "limit-offer", "limit-offer");
    const flagged = { ...env, FLAGS_ALL_ON: "on" } as Env;
    const alert = (window: "day" | "minute", limit: number) => ({
      workspaceId: workspace.id,
      reminder: false,
      since: new Date(),
      problem: { kind: "usage-limited" as const, window, limit },
    });
    const day = alert("day", 10_000);
    const offered = async (on: Env, input = day) => {
      const [out] = await offerUpgrades(on, db, [input]);
      return out!.problem.kind === "usage-limited" && out!.problem.upgrade;
    };

    expect(await offered(flagged)).toEqual({ name: "Paid", relaysPerDay: 25_000 });
    expect(await offered(env)).toBeUndefined();
    // A database that can't answer still leaves the alert to send.
    const broken = createDb({
      prepare: () => {
        throw new Error("down");
      },
    } as unknown as D1Database);
    expect(await offerUpgrades(flagged, broken, [day])).toEqual([day]);
    expect(await offered(flagged, alert("minute", 600))).toBeUndefined();

    const own = { minute: 600, day: 10_000, jobsPerMonth: null, operatorId: user.id, reason: null };
    await setUsageLimits(db, workspace.id, own);
    expect(await offered(flagged)).toBeUndefined();
    await setUsageLimits(db, workspace.id, null);
    await setWorkspacePlan(db, workspace.id, {
      plan: "paid",
      endsAt: null,
      operatorId: null,
      reason: null,
    });
    expect(await offered(flagged)).toBeUndefined();
  });

  test("ping once per workspace a day", () => {
    const ping = { kind: "usage_limited", workspaceId: "w1", window: "day", limit: 1 } as const;
    expect(pingKey({ ...ping, day: "2026-12-08" })).toBe("usage_limited:w1:2026-12-08");
    // A soft limit's ping still goes out on a day the minute's limit already sent one.
    expect(pingKey({ ...ping, day: "2026-12-08", soft: true })).toBe(
      "usage_limited:w1:2026-12-08:soft",
    );
  });
});
