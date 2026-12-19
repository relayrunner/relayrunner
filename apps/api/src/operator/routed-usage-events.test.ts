import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { oldestRollupDay } from "../ingest/job-rollup-dirty.ts";
import { HOUR_MS } from "../time.ts";
import * as testing from "../testing.ts";
import type { ProductEvent } from "./product-events.ts";
import { sendRoutedUsage } from "./routed-usage-events.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function workspace() {
  const { cookie } = await testing.signIn(env);
  const slug = `usage-${crypto.randomUUID().slice(0, 8)}`;
  return (await testing.createWorkspace(env, cookie, slug, slug)).workspace;
}

const runner = {
  runnerGroupName: "",
  machineId: "",
  provider: "",
  usageType: 0,
  public: 0,
};

function capture() {
  const sent: ProductEvent[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    sent.push(...(JSON.parse(init.body as string) as { batch: ProductEvent[] }).batch);
    return new Response("{}");
  }) as typeof fetch;
  return { sent, fetcher };
}

describe("routed usage events", () => {
  test("sends settled routed hours per step and runner size, once", async () => {
    const ws = await workspace();
    const db = createDb(env.DB);
    const now = Math.floor(Date.now() / HOUR_MS) * HOUR_MS + 5 * 60_000;
    const hour = now - 10 * HOUR_MS;
    const row = { installationId: ws.installationId, ...runner, ran: 1, hour: new Date(hour) };
    await db.insert(schema.jobRollupState).values({
      installationId: ws.installationId,
      builtThrough: new Date(now - 5 * 60_000),
      usageSentThrough: new Date(hour - HOUR_MS),
    });
    for (const value of [
      // Two label sets on the same GitHub size add up.
      {
        ...row,
        runner: "github:linux-2-core",
        labels: '["ubuntu-latest"]',
        step: "github",
        jobs: 2,
        runMs: 300_000,
        roundedMinutes: 6,
      },
      {
        ...row,
        // Another row for the same runner: a public repo's.
        runner: "github:linux-2-core",
        public: 1,
        labels: '["ubuntu-24.04"]',
        step: "github",
        jobs: 1,
        runMs: 200_000,
        roundedMinutes: 4,
        costMicros: 1_500,
      },
      {
        ...row,
        runner: "machine:abc",
        labels: '["rr-abc"]',
        step: "machine",
        jobs: 1,
        runMs: 60_000,
        roundedMinutes: 1,
      },
      // Observed only, and routed but never started: not sent.
      { ...row, runner: "self-hosted", labels: '["self-hosted"]', step: "", jobs: 9 },
      { ...row, runner: "machine:abc", labels: '["rr-abc"]', step: "machine", ran: 0, jobs: 4 },
      // Inside the rollup's rebuild window: waits.
      {
        ...row,
        runner: "machine:abc",
        labels: '["rr-abc"]',
        step: "machine",
        hour: new Date(now - HOUR_MS),
        jobs: 1,
      },
    ])
      await db.insert(schema.jobRollupHour).values(value);

    const off = capture();
    expect(
      await sendRoutedUsage({ ...env, POSTHOG_TOKEN: undefined }, new Date(now), off.fetcher),
    ).toBe(0);
    expect(off.sent).toEqual([]);

    const { sent, fetcher } = capture();
    await sendRoutedUsage({ ...env, POSTHOG_TOKEN: "phc_test" }, new Date(now), fetcher);
    const ours = sent.filter((event) => event.distinct_id === `workspace:${ws.id}`);
    expect(ours).toEqual([
      {
        event: "routed_usage",
        uuid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-/),
        distinct_id: `workspace:${ws.id}`,
        timestamp: new Date(hour).toISOString(),
        properties: expect.objectContaining({
          $groups: { workspace: ws.id },
          step: "github",
          platform: "linux",
          vcpus: 2,
          jobs: 3,
          minutes: 8.33,
          rounded_minutes: 10,
          cost_usd: 0.0015,
        }),
      },
      expect.objectContaining({
        properties: expect.objectContaining({
          step: "machine",
          platform: "other",
          vcpus: 0,
          jobs: 1,
        }),
      }),
    ]);
    const [mark] = await db
      .select({ to: schema.jobRollupState.usageSentThrough })
      .from(schema.jobRollupState)
      .where(eq(schema.jobRollupState.installationId, ws.installationId));
    // The rollup builds the 3 hours before built_through again, so they wait.
    expect(mark?.to).toEqual(new Date(now - 5 * 60_000 - 3 * HOUR_MS));

    const again = capture();
    await sendRoutedUsage({ ...env, POSTHOG_TOKEN: "phc_test" }, new Date(now), again.fetcher);
    expect(again.sent.filter((event) => event.distinct_id === `workspace:${ws.id}`)).toEqual([]);
  });

  test("starts a first send at the oldest day the rollup builds, a week at a time", async () => {
    const ws = await workspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const floor = oldestRollupDay(now);
    await db.insert(schema.jobRollupState).values({
      installationId: ws.installationId,
      builtThrough: new Date(now),
    });
    const row = { installationId: ws.installationId, ...runner, ran: 1, step: "machine" };
    await db.insert(schema.jobRollupHour).values([
      { ...row, runner: "machine:a", labels: '["rr-a"]', hour: new Date(floor + HOUR_MS), jobs: 1 },
      // Past the first week: the next run.
      {
        ...row,
        runner: "machine:a",
        labels: '["rr-a"]',
        hour: new Date(floor + 8 * 24 * HOUR_MS),
        jobs: 2,
      },
    ]);
    const first = capture();
    await sendRoutedUsage({ ...env, POSTHOG_TOKEN: "phc_test" }, new Date(now), first.fetcher);
    const mine = (events: ProductEvent[]) =>
      events.filter((e) => e.distinct_id === `workspace:${ws.id}`).map((e) => e.properties.jobs);
    expect(mine(first.sent)).toEqual([1]);
    const second = capture();
    await sendRoutedUsage({ ...env, POSTHOG_TOKEN: "phc_test" }, new Date(now), second.fetcher);
    expect(mine(second.sent)).toEqual([2]);
  });
});
