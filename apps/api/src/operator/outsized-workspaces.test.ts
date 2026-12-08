import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { usageLimitAlerts, usageLimitOutcome } from "../alerts/usage-issues.ts";
import type { HealthAlert } from "./health-issues.ts";
import { outsizedWorkspaces } from "./outsized-workspaces.ts";
import { pingKey } from "./operator-pings.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function workspace(slug: string, jobs: number, hour: Date) {
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, slug, slug);
  await createDb(env.DB)
    .insert(schema.jobCount)
    .values({ installationId: workspace.installationId, hour, success: jobs });
  return workspace;
}

describe("outsizedWorkspaces", () => {
  test("names a workspace past a quarter of the last day's jobs, and no small one", async () => {
    const at = new Date(Date.UTC(2030, 0, 2, 12));
    const hour = new Date(at.getTime() - 3_600_000);
    const heavy = await workspace("outsized-heavy", 9_000, hour);
    await workspace("outsized-light", 3_000, hour);
    // Past the share, but under the floor of jobs.
    await workspace("outsized-quiet", 4_000, new Date(at.getTime() - 30 * 3_600_000));
    expect(await outsizedWorkspaces(createDb(env.DB), at)).toEqual([
      { workspaceId: heavy.id, jobs: 9_000, total: 12_000, relays: 0 },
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
        problem: { kind: "usage-limited", window: "day", limit: 10_000 },
      },
    ]);
    expect(usageLimitOutcome("w1", null)).toEqual({ key: "usage-limit:w1", kind: "usage-limit" });
  });

  test("ping once per workspace a day", () => {
    const ping = { kind: "usage_limited", workspaceId: "w1", window: "day", limit: 1 } as const;
    expect(pingKey({ ...ping, day: "2026-12-08" })).toBe("usage_limited:w1:2026-12-08");
  });
});
