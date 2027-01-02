import type { RouterWeek } from "@relayrunner/api-types";
import { lt } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { setDefaultRouter } from "../routing/runner-orders.ts";
import { saveNextReportDays } from "../ingest/job-report-days.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const INSTALLATION = 8400;
const APP = 841;
const SITE = 842;
// Three UTC days back, so the API's window still reaches it.
const ORIGIN = Math.floor(Date.now() / DAY_MS) * DAY_MS - 3 * DAY_MS;

type Timing = typeof schema.jobTiming.$inferInsert;
type Decision = typeof schema.routeDecision.$inferInsert;

let ids = 980_000;

/** A job that finished an hour into `day`, in run `runId`. */
function timing(runId: number, day: number, job: Partial<Timing> = {}): Timing {
  ids += 1;
  const completed = ORIGIN + day * DAY_MS + 3_600_000;
  return {
    id: ids,
    installationId: INSTALLATION,
    repositoryId: APP,
    repositoryFullName: "acme/app",
    runId,
    runAttempt: 1,
    workflowName: "CI",
    name: "test",
    labels: ["rr-abc"],
    conclusion: "success",
    runnerName: "runner",
    provider: "machine",
    costMicros: 0,
    startedAt: new Date(completed - 120_000),
    completedAt: new Date(completed),
    ...job,
  };
}

const pick = (workspaceId: string, runId: number, row: Partial<Decision> = {}): Decision => ({
  workspaceId,
  repositoryId: APP,
  runId,
  runAttempt: 1,
  pickJobId: `pick-${runId}`,
  step: "machine",
  runner: "rr-abc",
  skipped: [],
  notInOrder: [],
  machine: [],
  github: [],
  createdAt: new Date(ORIGIN),
  ...row,
});

const unroutable = (workspaceId: string, repository: string, walk: object | null) => ({
  workspaceId,
  type: "job.unroutable",
  occurredAt: new Date(ORIGIN + DAY_MS),
  data: { repository, runId: 1, runAttempt: 1, workflow: "CI", job: "relay", reason: "no", walk },
});

const skipped = [{ key: "machine", reason: "no_machine" }];

describe("router week", () => {
  test("counts each order's own jobs by provider and day, and the ones it couldn't run", async () => {
    const { cookie: signedIn } = await testing.signIn(env);
    const { workspace, cookie } = await testing.createWorkspace(env, signedIn, "Week", "week");
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values({
      id: INSTALLATION,
      accountId: INSTALLATION,
      accountLogin: "week-org",
      accountType: "Organization",
    });
    await testing.useInstallation(env, workspace.id, INSTALLATION);
    await db.insert(schema.githubRepository).values([
      {
        id: APP,
        installationId: INSTALLATION,
        fullName: "acme/app",
        private: true,
        githubStateAt: new Date(),
      },
      {
        id: SITE,
        installationId: INSTALLATION,
        fullName: "acme/site",
        private: true,
        githubStateAt: new Date(),
      },
    ]);
    const id = workspace.id;
    const blacksmith = { step: "blacksmith", runner: "blacksmith-4vcpu-ubuntu-2404" };
    const onBlacksmith = { labels: ["blacksmith-4vcpu-ubuntu-2404"], provider: "blacksmith" };
    for (const row of [
      pick(id, 1),
      pick(id, 2, blacksmith),
      pick(id, 3, { router: "lite" }),
      pick(id, 4, { repositoryId: SITE, ownOrder: true }),
      // A router config wins over the repo's own order.
      pick(id, 5, { ...blacksmith, repositoryId: SITE, router: "lite" }),
    ])
      await db.insert(schema.routeDecision).values(row);
    const site = { repositoryId: SITE, repositoryFullName: "acme/site" };
    for (const row of [
      // The pick itself, a job that named its runner, and one no runner started: left out.
      timing(1, 0, { labels: ["relayrunner"] }),
      timing(1, 0, { labels: ["ubuntu-latest"], provider: "github" }),
      timing(1, 0, { runnerName: null, startedAt: null }),
      timing(1, 0),
      timing(1, 2),
      timing(2, 2, { ...onBlacksmith, costMicros: 1_500 }),
      timing(2, 2, { ...onBlacksmith, costMicros: null }),
      // From before jobs kept their provider and cost: its pick's step.
      timing(3, 1, { provider: null, costMicros: null }),
      timing(4, 1, site),
      timing(5, 1, { ...site, ...onBlacksmith, costMicros: 2_000 }),
      // Before the window.
      timing(1, -1),
    ])
      await db.insert(schema.jobTiming).values(row);
    for (const row of [
      unroutable(id, "acme/app", { step: null, skipped, notInOrder: [] }),
      unroutable(id, "acme/app", null),
      unroutable(id, "acme/app", { step: null, skipped: [], notInOrder: [], router: "gone" }),
      unroutable(id, "acme/app", { step: null, skipped, notInOrder: [], router: "lite" }),
      unroutable(id, "acme/site", { step: null, skipped, notInOrder: [], ownOrder: true }),
    ])
      await db.insert(schema.activityEvent).values(row);

    const read = async (scope = "") => {
      const window = new URLSearchParams({
        from: `${ORIGIN}`,
        to: `${ORIGIN + 2.5 * DAY_MS}`,
        origin: `${ORIGIN}`,
      });
      for (const [key, value] of new URLSearchParams(scope)) window.set(key, value);
      const res = await testing.call(
        env,
        `/workspaces/${id}/router-week?${window}`,
        cookie,
        undefined,
        "GET",
      );
      expect(res.status).toBe(200);
      return (await res.json()) as RouterWeek;
    };

    const workspaceOrder = await read();
    expect(workspaceOrder).toMatchObject({
      starts: [ORIGIN, ORIGIN + DAY_MS, ORIGIN + 2 * DAY_MS],
      jobs: 4,
      costMicros: 1_500,
      failed: 3,
    });
    expect(workspaceOrder.providers).toEqual([
      { provider: "blacksmith", jobs: 2, costMicros: 1_500, bars: [0, 0, 2] },
      { provider: "machine", jobs: 2, costMicros: 0, bars: [1, 0, 1] },
    ]);
    expect(workspaceOrder.reasons.map(({ reason }) => reason).sort()).toEqual([
      "no_machine",
      "other",
      "unknown_router",
    ]);

    const lite = await read("&router=lite");
    expect(lite).toMatchObject({ jobs: 2, costMicros: 2_000, failed: 1 });
    expect(lite.providers).toEqual([
      { provider: "blacksmith", jobs: 1, costMicros: 2_000, bars: [0, 1, 0] },
      { provider: "machine", jobs: 1, costMicros: null, bars: [0, 1, 0] },
    ]);

    const ownOrder = await read("&repo=acme/site");
    expect(ownOrder).toMatchObject({ jobs: 1, costMicros: 0, failed: 1 });

    const unused = await read("&router=unused");
    expect(unused).toMatchObject({ jobs: 0, costMicros: null, providers: [], failed: 0 });
    expect(unused.starts).toHaveLength(3);

    // The same answers once the finished days are saved, without their jobs being read again.
    const orders = ["", "&router=lite", "&repo=acme/site"];
    const unsaved = await Promise.all(orders.map((scope) => read(scope)));
    // Midnight in New York, so the week starts and ends inside a saved day.
    const east = `&from=${ORIGIN + 5 * HOUR_MS}&origin=${ORIGIN + 5 * HOUR_MS}`;
    const unsavedEast = await read(east);
    expect(unsavedEast).toMatchObject({ jobs: 3, costMicros: 1_500 });
    await saveNextReportDays(db, INSTALLATION, ORIGIN - DAY_MS, ORIGIN + 3 * DAY_MS);
    await db
      .delete(schema.jobTiming)
      .where(lt(schema.jobTiming.completedAt, new Date(ORIGIN + 2 * DAY_MS)));
    expect(await Promise.all(orders.map((scope) => read(scope)))).toEqual(unsaved);
    expect(await read(east)).toEqual(unsavedEast);

    // The repo's own order becomes a router config: it has the jobs from before, which named no
    // router, and the next ones, which are saved with its name too.
    const shared = `/workspaces/${id}/runner-order?router=shared`;
    await testing.call(env, shared, cookie, { steps: [{ key: "github" }] }, "PUT");
    await db
      .insert(schema.repoRouter)
      .values({ workspaceId: id, repositoryId: SITE, repository: "acme/site", router: "shared" });
    await db
      .insert(schema.routeDecision)
      .values(pick(id, 6, { repositoryId: SITE, ownOrder: true, router: "shared" }));
    await db
      .insert(schema.jobTiming)
      .values(
        timing(6, 2, { ...site, name: "deploy", completedAt: new Date(ORIGIN + 2 * DAY_MS) }),
      );
    for (const scope of ["&router=shared", "&repo=acme/site"]) {
      const week = await read(scope);
      expect(week).toMatchObject({ jobs: 2, failed: 1 });
      expect(week.uses[0]!.jobs.map(({ name, unnamed }) => [name, unnamed]).sort()).toEqual(
        ["deploy", "test"].map((name) => [name, scope.includes("router") ? true : undefined]),
      );
    }
    // Neither the workspace's order nor another router has them.
    expect(await read()).toMatchObject({ jobs: workspaceOrder.jobs, failed: 3 });
    expect((await read("&router=lite")).uses.flatMap(({ jobs }) => jobs)).not.toContainEqual(
      expect.objectContaining({ unnamed: true }),
    );

    // After a rename it keeps them: they never named it.
    await testing.call(env, shared, cookie, { name: "previews" }, "PATCH");
    expect(await read("&router=previews")).toMatchObject({ jobs: 2, failed: 1 });
  });

  test("lists the workflows that use each order, with jobs that last ran before the window", async () => {
    const { cookie: signedIn } = await testing.signIn(env);
    const { workspace, cookie } = await testing.createWorkspace(env, signedIn, "Uses", "uses");
    const db = createDb(env.DB);
    const installation = INSTALLATION + 1;
    await db.insert(schema.githubInstallation).values({
      id: installation,
      accountId: installation,
      accountLogin: "uses-org",
      accountType: "Organization",
    });
    await testing.useInstallation(env, workspace.id, installation);
    const id = workspace.id;
    const route = async (runId: number, relay: string, row: Partial<Decision> = {}) => {
      const [saved] = await db
        .insert(schema.routeDecision)
        .values(pick(id, runId, { pickJobId: `${runId}-${relay}`, ...row }))
        .returning({ id: schema.routeDecision.id });
      await db.insert(schema.routeDecisionRelay).values({ decisionId: saved!.id, job: relay });
    };
    const label = (name: string) => ({ runner: name });
    await route(101, "relay-test (node 24)", label("rr-a"));
    await route(101, "relay-test (node 26)", label("rr-b"));
    await route(101, "relay-lint", { ...label("rr-c"), router: "lite" });
    // A relay under a name that doesn't say which job it's for.
    await route(102, "relay", label("rr-d"));
    // Picks from before the window.
    const old = ORIGIN - 5 * DAY_MS;
    await route(90, "relay-publish", { createdAt: new Date(old + 2_000) });
    await route(91, "relay-smoke", { createdAt: new Date(old + 2_000), router: "lite" });
    // Another workflow's relay of the same name, right after.
    await route(92, "relay-publish", { createdAt: new Date(old + 5_000), router: "lite" });
    await db.insert(schema.workflowRun).values({
      id: 92,
      runAttempt: 1,
      installationId: installation,
      repositoryId: APP,
      repositoryFullName: "acme/app",
      workflowName: "Nightly",
      event: "schedule",
      headSha: "abc",
      status: "completed",
      githubUpdatedAt: new Date(old),
    });
    const inUses = { installationId: installation };
    for (const row of [
      timing(101, 0, { ...inUses, name: "test (node 24)", labels: ["rr-a"] }),
      timing(101, 1, { ...inUses, name: "test (node 26)", labels: ["rr-b"] }),
      timing(101, 0, { ...inUses, name: "lint", labels: ["rr-c"] }),
      timing(102, 1, { ...inUses, name: "test", workflowName: "Docs", labels: ["rr-d"] }),
      timing(102, 2, { ...inUses, name: "Docs build", workflowName: "Docs", labels: ["rr-d"] }),
    ])
      await db.insert(schema.jobTiming).values(row);
    const listed = async (relayJob: string, workflow: string, file: string, seen: number) => {
      const [row] = await db
        .insert(schema.autoJob)
        .values({
          workspaceId: id,
          repositoryId: APP,
          repository: "acme/app",
          workflowPath: `.github/workflows/${file}`,
          workflow,
          relayJob,
          lastSeenAt: new Date(seen),
        })
        .returning({ id: schema.autoJob.id });
      return row!.id;
    };
    const test = await listed("relay-test", "CI", "ci.yml", ORIGIN);
    const lint = await listed("relay-lint", "CI", "ci.yml", ORIGIN);
    const publish = await listed("relay-publish", "Release", "release.yml", old);
    const smoke = await listed("relay-smoke", "Release", "release.yml", old);
    await listed("relay-gone", "Old", "old.yml", ORIGIN - 40 * DAY_MS);

    const uses = async (scope = "") => {
      const window = `from=${ORIGIN}&to=${ORIGIN + 2.5 * DAY_MS}&origin=${ORIGIN}`;
      const path = `/workspaces/${id}/router-week?${window}${scope}`;
      const res = await testing.call(env, path, cookie, undefined, "GET");
      expect(res.status).toBe(200);
      return ((await res.json()) as RouterWeek).uses;
    };
    const at = (day: number) => ORIGIN + day * DAY_MS + 3_600_000;
    const app = { repositoryId: APP, repository: "acme/app" };

    expect(await uses()).toEqual([
      {
        ...app,
        workflow: "Docs",
        file: null,
        jobs: [
          {
            name: "Docs build",
            shown: "Docs build",
            autoJobId: null,
            runs: 1,
            lastAt: at(2),
            unnamed: true,
          },
          { name: "test", shown: "test", autoJobId: null, runs: 1, lastAt: at(1), unnamed: true },
        ],
        runs: 2,
        lastAt: at(2),
      },
      {
        ...app,
        workflow: "CI",
        file: "ci.yml",
        jobs: [
          { name: "test", shown: "test", autoJobId: test, runs: 2, lastAt: at(1), unnamed: true },
        ],
        runs: 2,
        lastAt: at(1),
      },
      {
        ...app,
        workflow: "Release",
        file: "release.yml",
        jobs: [
          { name: "publish", shown: null, autoJobId: publish, runs: 0, lastAt: old, unnamed: true },
        ],
        runs: 0,
        lastAt: old,
      },
    ]);
    expect(
      (await uses("&router=lite")).map(({ file, jobs }) => [file, jobs.map((j) => j.autoJobId)]),
    ).toEqual([
      ["ci.yml", [lint]],
      ["release.yml", [smoke]],
    ]);

    // The same once the finished days are saved, without their jobs being read again.
    const unsaved = [await uses(), await uses("&router=lite")];
    await saveNextReportDays(db, installation, ORIGIN - DAY_MS, ORIGIN + 3 * DAY_MS);
    await db
      .delete(schema.jobTiming)
      .where(lt(schema.jobTiming.completedAt, new Date(ORIGIN + 2 * DAY_MS)));
    expect([await uses(), await uses("&router=lite")]).toEqual(unsaved);

    // Another default keeps its own jobs, and the first router the ones it ran.
    await setDefaultRouter(db, id, "lite", false);
    await db.insert(schema.routerConfig).values({
      workspaceId: id,
      name: "lite",
      runnerOrder: '{"steps":[{"key":"github"}]}',
      updatedAt: new Date(),
    });
    expect([await uses("&router=standard"), await uses()]).toEqual(unsaved);
    // A job its relay named no router for, on the new default.
    await route(93, "relay-smoke", {
      createdAt: new Date(old + 4_000),
      router: "lite",
      ownOrder: true,
    });
    const [, release] = await uses();
    expect(release!.jobs).toMatchObject([{ name: "smoke", unnamed: true }]);
  });

  test("turns down someone outside the workspace", async () => {
    const { cookie: signedIn } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, signedIn, "Closed", "closed");
    const { cookie } = await testing.signIn(env);
    const path = `/workspaces/${workspace.id}/router-week`;
    const res = await testing.call(env, path, cookie, undefined, "GET");
    expect([403, 404]).toContain(res.status);
  });
});
