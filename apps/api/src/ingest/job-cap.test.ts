import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { setUsageLimits } from "../routing/usage-limits.ts";
import { forgetJobCaps, monthStart, pastJobCap } from "./job-cap.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

afterEach(() => forgetJobCaps());

const now = Date.UTC(2030, 4, 20, 12);

async function seed(slug: string, jobsThisMonth: number, jobsLastMonth = 0) {
  const { cookie } = await testing.signIn(env);
  const { workspace, user } = await testing
    .createWorkspace(env, cookie, slug, slug)
    .then((created) => ({ ...created, user: created.workspace.members[0]!.userId }));
  const db = createDb(env.DB);
  await db.insert(schema.jobCount).values([
    {
      installationId: workspace.installationId,
      hour: new Date(now - 3_600_000),
      success: jobsThisMonth,
    },
    {
      installationId: workspace.installationId,
      hour: new Date(Date.UTC(2030, 3, 30, 12)),
      success: jobsLastMonth,
    },
  ]);
  return { workspace, user, db };
}

describe("pastJobCap", () => {
  test("is false without a cap, however many jobs", async () => {
    const { workspace, db } = await seed("cap-none", 1_000_000);
    expect(await pastJobCap(db, workspace.installationId, now)).toBe(false);
  });

  test("counts only this month's jobs against the cap", async () => {
    const { workspace, user, db } = await seed("cap-month", 90, 1_000);
    const cap = { minute: null, day: null, operatorId: user, reason: null };
    await setUsageLimits(db, workspace.id, { ...cap, jobsPerMonth: 100 });
    expect(await pastJobCap(db, workspace.installationId, now)).toBe(false);
    forgetJobCaps();
    await setUsageLimits(db, workspace.id, { ...cap, jobsPerMonth: 90 });
    expect(await pastJobCap(db, workspace.installationId, now)).toBe(true);
  });

  test("monthStart is the UTC first of the month", () => {
    expect(monthStart(now).toISOString()).toBe("2030-05-01T00:00:00.000Z");
  });
});
