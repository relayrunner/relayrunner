import type { JobEstimates } from "@relayrunner/api-types";
import { BASE_BOOK, SKIPS_PERSONAL_ACCOUNTS, SKIPS_PUBLIC_REPOS } from "@relayrunner/providers";
import { relayInputs, RUNNER_EXAMPLES } from "@relayrunner/runner-order";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { DAY_MS } from "../time.ts";
import { historyQuery } from "./job-estimate-days.ts";
import {
  estimateJobs,
  type History,
  type JobHistory,
  narrow,
  type RelayPick,
  relaysNamedFor,
} from "./job-estimates.ts";

const NOW = Date.now();
const MINUTE = 60_000;
const GITHUB = "github:linux-2-core";
const DEPOT = "depot:depot-ubuntu-24.04";
const githubRate = BASE_BOOK.usd("github", "linux-2-core", NOW)!;

const linux = (provider: string, label: string, vcpus: number | null) => ({
  labels: provider === "machine" ? ["self-hosted"] : [label],
  group: provider === "github" ? "GitHub Actions" : null,
  provider,
  label,
  vcpus,
  platform: provider === "machine" ? null : ("linux" as const),
});

const lanes: History["lanes"] = {
  machine: linux("machine", "Self-hosted", null),
  [GITHUB]: linux("github", "ubuntu-latest", 2),
  [DEPOT]: linux("depot", "depot-ubuntu-24.04", 2),
};

function job(fields: Partial<JobHistory> = {}): JobHistory {
  return {
    repositoryId: 1,
    repository: "acme/app",
    isPublic: false,
    isPersonal: false,
    workflow: "CI",
    name: "test",
    times: { [GITHUB]: { runs: 20, ms: 10 * MINUTE, varies: false } },
    placed: [{ step: "github", lane: GITHUB, passed: [], runs: 100 }],
    inputs: relayInputs({
      machine: ["self-hosted"],
      github: ["ubuntu-latest"],
      depot: ["depot-ubuntu-24.04"],
    }),
    unsure: [],
    router: null,
    relay: null,
    ...fields,
  };
}

const run = (jobs: JobHistory[], ratios: History["ratios"] = {}) =>
  estimateJobs({ lanes, ratios, jobs }, ["github", "machine", "depot"], BASE_BOOK, NOW);

describe("job estimates", () => {
  test("uses the job's own runs once there are enough", () => {
    const [{ steps }] = run([job()]).jobs;
    expect(steps.github).toEqual({
      runner: "ubuntu-latest",
      ms: 10 * MINUTE,
      usd: 10 * githubRate,
      basis: "runs",
      runs: 20,
    });
  });

  test("scales another runner's time by how the two compare", () => {
    const ratios = { machine: { [GITHUB]: { ratio: 0.5, sharedJobs: 4 } } };
    // Two runs of its own are too few to go on.
    const times = {
      ...job().times,
      machine: { runs: 2, ms: 30 * MINUTE, varies: false },
    };
    const [{ steps }] = run([job({ times })], ratios).jobs;
    expect(steps.machine).toEqual({
      runner: "Self-hosted",
      ms: 5 * MINUTE,
      usd: 0,
      basis: "speed",
      runs: 20,
      from: "ubuntu-latest",
      sharedJobs: 4,
    });
  });

  test("guesses from a runner of the same size, and from nothing else", () => {
    const same = run([job()]).jobs[0]!.steps;
    expect(same.depot).toMatchObject({ basis: "size", from: "ubuntu-latest", ms: 10 * MINUTE });
    expect(same.depot!.usd).toBeGreaterThan(0);
    // A machine's size isn't known, but it's free however long the job takes.
    expect(same.machine).toMatchObject({ basis: "none", ms: null, usd: 0 });
    const bigger = { ...job().inputs!, depot: ["depot-ubuntu-24.04-4"] };
    expect(run([job({ inputs: bigger })]).jobs[0]!.steps.depot).toMatchObject({
      basis: "none",
      ms: null,
      usd: null,
    });
  });

  test("leaves out steps the job can't run on", () => {
    const inputs = relayInputs({ github: ["ubuntu-latest"], depot: ["auto"] });
    expect(Object.keys(run([job({ inputs })]).jobs[0]!.steps)).toEqual(["github"]);
    // Public repos never run on machines, and GitHub's standard runners are free there.
    const open = run([job({ isPublic: true })]).jobs[0]!.steps;
    expect(open.machine).toBeUndefined();
    expect(open.github!.usd).toBe(0);
  });

  test("sizes a sandbox as the job's other runners, whatever its input says", () => {
    const inputs = relayInputs({ github: ["ubuntu-latest"], modal: ["auto"] });
    const on = (inputs: JobHistory["inputs"], isPublic = false) =>
      estimateJobs(
        { lanes, ratios: {}, jobs: [job({ inputs, isPublic })] },
        ["modal"],
        BASE_BOOK,
        NOW,
      ).jobs[0]?.steps.modal;
    expect(on(inputs)).toMatchObject({ runner: "Modal 2 vCPU", basis: "size", ms: 10 * MINUTE });
    expect(on(inputs, true)).toBeUndefined();
    expect(on(relayInputs({ github: ["macos-latest"], modal: ["auto"] }))).toBeUndefined();
  });

  test("sizes a sandbox as the Router page sets it", () => {
    const setting = {
      id: 1,
      repositoryId: 1,
      repository: "acme/app",
      workflowPath: ".github/workflows/ci.yml",
      workflow: "CI",
      relayJob: "relay-test",
      size: 8,
      cpus: null,
      first: null,
      pinned: null,
      updatedAt: null,
      lastSeenAt: NOW,
    };
    const inputs = relayInputs({ github: ["ubuntu-latest"], modal: ["auto"] });
    const on = (size: number | null) =>
      estimateJobs({ lanes, ratios: {}, jobs: [job({ inputs })] }, ["modal"], BASE_BOOK, NOW, {
        size: 4,
        jobs: [
          { ...setting, pinned: ["github"] },
          { ...setting, size },
          // A later workflow file with the same name doesn't override the first auto job.
          { ...setting, workflowPath: ".github/workflows/other.yml", size: 2 },
        ],
      }).jobs[0]!.steps.modal!.runner;
    expect(on(8)).toBe("Modal 8 vCPU");
    expect(on(null)).toBe("Modal 4 vCPU");
  });

  test("keeps larger macOS runners apart from the standard one", () => {
    const mac = {
      ...linux("github", "macOS", 3),
      labels: ["macos-latest"],
      platform: "macos" as const,
    };
    const times = {
      "github:macos": { runs: 50, ms: 10 * MINUTE, varies: false },
      machine: { runs: 20, ms: 4 * MINUTE, varies: false },
    };
    const inputs = relayInputs({ machine: ["self-hosted"], github: ["macos-latest-xlarge"] });
    const placed = [{ step: "github", lane: "github:macos", passed: [], runs: 200 }];
    const { jobs, alternatives } = estimateJobs(
      {
        lanes: { ...lanes, "github:macos": mac },
        ratios: {},
        jobs: [job({ inputs, times, placed })],
      },
      ["github", "machine"],
      BASE_BOOK,
      NOW,
    );
    expect(jobs[0]!.steps.github).toMatchObject({ runner: "macos-latest-xlarge", basis: "none" });
    expect(alternatives).toEqual([]);
  });

  test("goes by the job's own runs where its pick can't say", () => {
    const depot = { [DEPOT]: { runs: 9, ms: MINUTE, varies: false } };
    const on = (times: JobHistory["times"]) =>
      run([job({ times, unsure: ["depot"] })]).jobs[0]!.steps.depot;
    expect(on(depot)).toMatchObject({ basis: "runs", ms: MINUTE });
    expect(on(job().times)).toBeUndefined();
  });

  test("keeps a personal account's jobs off providers that only serve organizations", () => {
    const key = SKIPS_PERSONAL_ACCOUNTS[0]!;
    const inputs = relayInputs({ github: ["ubuntu-latest"], [key]: [RUNNER_EXAMPLES[key]] });
    const on = (isPersonal: boolean) =>
      estimateJobs(
        { lanes, ratios: {}, jobs: [job({ inputs, isPersonal })] },
        ["github", key],
        BASE_BOOK,
        NOW,
      ).jobs[0]!.steps[key];
    expect(on(false)).toBeDefined();
    expect(on(true)).toBeUndefined();
  });

  test("prices a larger GitHub runner", () => {
    const large = "github:ubuntu-24.04-16core";
    const [{ steps }] = estimateJobs(
      {
        lanes: { ...lanes, [large]: linux("github", "ubuntu-24.04-16core", 16) },
        ratios: {},
        jobs: [
          job({
            inputs: relayInputs({ github: ["ubuntu-24.04-16core"] }),
            times: { [large]: { runs: 50, ms: 10 * MINUTE, varies: false } },
          }),
        ],
      },
      ["github"],
      BASE_BOOK,
      NOW,
    ).jobs;
    expect(steps.github).toMatchObject({ basis: "runs", ms: 10 * MINUTE });
    expect(steps.github!.usd).toBeGreaterThan(10 * githubRate);
  });

  test("never takes a 2 vCPU runner to be as fast as GitHub's in a public repo", () => {
    const key = `${GITHUB}:public`;
    const bigger = { ...lanes, [key]: { ...linux("github", "ubuntu-latest", 4) } };
    const times = { [key]: { runs: 50, ms: 10 * MINUTE, varies: false } };
    const on = (label: string) => {
      const inputs = relayInputs({ github: ["ubuntu-latest"], depot: [label] });
      return estimateJobs(
        { lanes: bigger, ratios: {}, jobs: [job({ inputs, times, isPublic: true })] },
        ["github", "depot"],
        BASE_BOOK,
        NOW,
      ).jobs[0]!.steps;
    };
    expect(on("depot-ubuntu-24.04").github).toMatchObject({ basis: "runs", usd: 0 });
    expect(on("depot-ubuntu-24.04").depot).toMatchObject({ basis: "none", ms: null });
    expect(on("depot-ubuntu-24.04-4").depot).toMatchObject({ basis: "size", ms: 10 * MINUTE });
  });

  test("has no price for a runner paid from the balance", () => {
    const leased = { ...linux("depot", "Depot 4 vCPU", 4), leased: true as const };
    const times = { "depot:4cpu": { runs: 9, ms: MINUTE, varies: false } };
    const [{ steps }] = estimateJobs(
      { lanes: { ...lanes, "depot:4cpu": leased }, ratios: {}, jobs: [job({ times })] },
      ["depot"],
      BASE_BOOK,
      NOW,
    ).jobs;
    expect(steps.depot).toMatchObject({ runner: "Depot 4 vCPU", ms: MINUTE, usd: null });
  });

  test("keeps public repos off a provider that skips them, unless the job ran there", () => {
    const boat = SKIPS_PUBLIC_REPOS[0]!;
    const label = RUNNER_EXAMPLES[boat];
    const inputs = relayInputs({ github: ["ubuntu-latest"], [boat]: [label] });
    const on = (times: JobHistory["times"]) =>
      estimateJobs(
        { lanes, ratios: {}, jobs: [job({ inputs, isPublic: true, times })] },
        [boat],
        BASE_BOOK,
        NOW,
      ).jobs[0]?.steps[boat];
    expect(on(job().times)).toBeUndefined();
    const ran = { [`${boat}:${label}`]: { runs: 9, ms: MINUTE, varies: false } };
    expect(on(ran)).toMatchObject({ basis: "runs", ms: MINUTE });
  });

  test("has no price for a runner it can't price", () => {
    const inputs = relayInputs({ github: ["our-big-runner"] });
    const times = { "other:our-big-runner": { runs: 9, ms: MINUTE, varies: false } };
    const history = { ...lanes, "other:our-big-runner": linux("other", "our-big-runner", null) };
    const only = job({ inputs, times });
    const [{ steps }] = estimateJobs(
      { lanes: history, ratios: {}, jobs: [only] },
      ["github"],
      BASE_BOOK,
      NOW,
    ).jobs;
    expect(steps.github).toMatchObject({ runner: "our-big-runner", ms: MINUTE, usd: null });
  });

  describe("another order", () => {
    const measured = {
      ...job().times,
      machine: { runs: 20, ms: 4 * MINUTE, varies: false },
    };

    test("adds up what the runs would have saved", () => {
      const { alternatives } = run([job({ times: measured })]);
      expect(alternatives).toEqual([
        {
          first: "machine",
          runs: 100,
          usdSaved: expect.closeTo(1000 * githubRate, 6),
          msSaved: 600 * MINUTE,
        },
      ]);
    });

    test("leaves runs a step already passed on where they went", () => {
      const placed = [
        { step: "github", lane: GITHUB, passed: ["machine"], runs: 90 },
        { step: "github", lane: GITHUB, passed: [], runs: 10 },
        { step: "machine", lane: "machine", passed: [], runs: 50 },
      ];
      expect(run([job({ times: measured, placed })]).alternatives[0]).toMatchObject({ runs: 10 });
    });

    test("leaves out runs on another runner than the estimate's", () => {
      const placed = [
        { step: "github", lane: "github:macos", passed: [], runs: 200 },
        { step: "github", lane: GITHUB, passed: [], runs: 10 },
      ];
      expect(run([job({ times: measured, placed })]).alternatives[0]).toMatchObject({ runs: 10 });
    });

    test("never counts a guess or uneven times", () => {
      // Depot is only guessed from GitHub's size, and the machine has nothing.
      expect(run([job()]).alternatives).toEqual([]);
      const uneven = { ...measured, machine: { ...measured.machine, varies: true } };
      expect(run([job({ times: uneven })]).alternatives).toEqual([]);
    });

    test("leaves out a job set to its own first runner", () => {
      const auto = {
        id: 1,
        repositoryId: 1,
        repository: "acme/app",
        workflowPath: ".github/workflows/ci.yml",
        workflow: "CI",
        relayJob: "relay-test",
        size: null,
        cpus: null,
        first: "github" as const,
        pinned: null,
        updatedAt: null,
        lastSeenAt: NOW,
      };
      const only = job({ times: measured });
      const answer = estimateJobs(
        { lanes, ratios: {}, jobs: [only] },
        ["github", "machine"],
        BASE_BOOK,
        NOW,
        { size: 2, jobs: [auto] },
      );
      expect(answer.alternatives).toEqual([]);
      expect(answer.jobs).toHaveLength(1);
    });
  });
});

test("finds the relays named after a job", () => {
  const of = (job: string, names: (string | null)[]) => named(job, names, names);
  const named = (job: string, placed: (string | null)[], run: (string | null)[]) => {
    const picks = (all: (string | null)[]) => all.map((name) => ({ name }) as RelayPick);
    return relaysNamedFor(job, { run: picks(run), placed: picks(placed) }).map(({ name }) => name);
  };
  expect(of("test", ["relay-lint", "relay-test"])).toEqual(["relay-test"]);
  expect(of("Unit tests", ["relay-lint", "relay-unit-tests"])).toEqual(["relay-unit-tests"]);
  expect(of("ci / test", ["relay-test", "ci / relay-test"])).toEqual(["ci / relay-test"]);
  // A leg's own relay, or the one in front of the whole matrix.
  const legs = ["relay-test (node 22)", "relay-test (node 24)"];
  expect(of("test (node 24)", legs)).toEqual(["relay-test (node 24)"]);
  expect(of("test (node 24)", ["relay-lint", "relay-test"])).toEqual(["relay-test"]);
  const called = [
    "ci (linux) / relay-test (node 24)",
    "ci (mac) / relay-test (node 24)",
    "relay-ci",
  ];
  expect(of("ci (linux) / test (node 24)", called)).toEqual([called[0]]);
  expect(of("test (a / b)", ["relay-test (a / b)", "relay-test (a / c)"])).toHaveLength(1);
  // `init` numbers a relay whose name is taken, so it may be either.
  const taken = ["relay-test", "relay-test-2", "relay-test-e2e"];
  expect(of("test", taken)).toEqual(["relay-test", "relay-test-2"]);
  expect(named("test", ["relay-test-2"], taken)).toEqual(["relay-test-2"]);
  // Nothing took the name, so that's the relay of a job called `test-2`.
  expect(of("test", ["relay", "relay-test-2"])).toEqual([]);
  expect(of("test", [null, "relay", "relay-lint"])).toEqual([]);
});

test("rules out relays by the runners a job got in earlier runs", () => {
  const relay = (name: string | null, asked: string) => ({ name, asked }) as RelayPick;
  const [a, b, c] = [relay("a", "2 vCPU"), relay("b", "4 vCPU"), relay("c", "8 vCPU")];
  expect(
    narrow(
      [a, b],
      [a, b, c],
      [
        [a, b, c],
        [b, c],
      ],
    ),
  ).toEqual([b]);
  // By name when both have one, since what a relay asks for can change.
  expect(narrow([a, b], [a, b], [[relay("b", "8 vCPU")]])).toEqual([b]);
  expect(narrow([a, b], [a, b], [[relay(null, "4 vCPU")]])).toEqual([b]);
  // `a` may be what `old` was, so that run doesn't leave only `b`.
  expect(narrow([a, b], [a, b, c], [[relay("old", "2 vCPU"), b]])).toEqual([a, b]);
  // The job had another relay's runner then, so it says nothing either.
  expect(narrow([a, b], [a, b, c], [[c]])).toEqual([a, b]);
});

describe("GET /workspaces/:id/job-estimates", () => {
  let env: Env;
  let ids = 980_000;
  type Timing = typeof schema.jobTiming.$inferInsert;
  type Decision = typeof schema.routeDecision.$inferInsert;

  beforeAll(async () => {
    env = await testing.createTestEnv();
  });

  // A workspace whose jobs ran six times each on GitHub and on a machine.
  async function routedWorkspace(slug: string, installationId: number) {
    const { cookie: signedIn } = await testing.signIn(env);
    const { workspace, cookie } = await testing.createWorkspace(env, signedIn, slug, slug);
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values({
      id: installationId,
      accountId: installationId,
      accountLogin: `${slug}-org`,
      accountType: "Organization",
    });
    await testing.useInstallation(env, workspace.id, installationId);
    await db.insert(schema.githubRepository).values({
      id: installationId,
      installationId,
      fullName: `acme/${slug}`,
      private: true,
      githubStateAt: new Date(),
    });
    const timings: Timing[] = [];
    const picks: Decision[] = [];
    const runJob = (name: string, on: "github" | "machine", minutes: number, router?: string) => {
      ids += 1;
      const completed = NOW - 3_600_000;
      const runner = on === "github" ? "ubuntu-latest" : `rr-${ids}`;
      timings.push({
        id: ids,
        installationId,
        repositoryId: installationId,
        repositoryFullName: `acme/${slug}`,
        runId: ids,
        runAttempt: 1,
        workflowName: "CI",
        name,
        labels: [runner],
        conclusion: "success",
        runnerName: "runner",
        machineId: null,
        runnerGroupName: on === "github" ? "GitHub Actions" : "Default",
        startedAt: new Date(completed - minutes * MINUTE),
        completedAt: new Date(completed),
      });
      picks.push({
        workspaceId: workspace.id,
        repositoryId: installationId,
        runId: ids,
        runAttempt: 1,
        pickJobId: `pick-${ids}`,
        step: on,
        runner,
        // GitHub had the job after a full machine passed it on, every other time.
        skipped: on === "github" && ids % 2 ? [{ key: "machine", reason: "machine_full" }] : [],
        notInOrder: [],
        machine: ["self-hosted"],
        github: ["ubuntu-latest"],
        createdAt: new Date(completed - 3_600_000),
        ...(router && { router }),
      });
    };
    for (let i = 0; i < 6; i += 1)
      for (const name of ["lint", "build", "test (node 22)", "test (node 24)"]) {
        runJob(name, "github", 10);
        runJob(name, "machine", 4);
      }
    // Ran only on GitHub, so its time on a machine comes from the others.
    for (let i = 0; i < 6; i += 1) runJob("e2e", "github", 20);
    for (let i = 0; i < 6; i += 1) runJob("nightly", "github", 20, "lite");
    for (let i = 0; i < timings.length; i += 5) {
      await db.insert(schema.jobTiming).values(timings.slice(i, i + 5));
      await db.insert(schema.routeDecision).values(picks.slice(i, i + 4));
      if (picks[i + 4]) await db.insert(schema.routeDecision).values(picks[i + 4]!);
    }
    return { workspaceId: workspace.id, cookie, db, count: timings.length };
  }

  test("estimates every job on every step, from its own runs and the others'", async () => {
    const { workspaceId, cookie, db, count } = await routedWorkspace("estimates", 8810);
    const res = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as JobEstimates;
    expect(body.order).toEqual(["machine", "github"]);
    // A job that asks for a router config walks another order.
    expect(body.jobs.map(({ name, runs }) => [name, runs])).toEqual([
      ["build", 12],
      ["lint", 12],
      ["test (node 22)", 12],
      ["test (node 24)", 12],
      ["e2e", 6],
    ]);
    const e2e = body.jobs[4]!.steps;
    expect(e2e.github).toMatchObject({ basis: "runs", ms: 20 * MINUTE, runs: 6 });
    expect(e2e.machine).toMatchObject({ basis: "speed", ms: 8 * MINUTE, usd: 0, sharedJobs: 4 });
    // GitHub first takes longer and costs more, so there's nothing to say about it.
    expect(body.alternatives).toEqual([]);

    // That order's own estimates, once the workspace has it.
    const lite = `/workspaces/${workspaceId}/job-estimates?router=lite`;
    expect((await testing.call(env, lite, cookie)).status).toBe(404);
    await testing.call(
      env,
      `/workspaces/${workspaceId}/runner-order?router=lite`,
      cookie,
      { steps: [{ key: "github" }] },
      "PUT",
    );
    const asked = (await (await testing.call(env, lite, cookie)).json()) as JobEstimates;
    expect(asked.jobs.map(({ name }) => name)).toEqual(["nightly"]);

    // A repo linked to it uses its order for every job, and none of them the workspace's.
    const [{ repositoryId, repositoryFullName }] = await db
      .select()
      .from(schema.jobTiming)
      .where(eq(schema.jobTiming.installationId, 8810))
      .limit(1);
    const linked = {
      workspaceId,
      repositoryId,
      repository: repositoryFullName,
      router: "lite",
    };
    await db.insert(schema.repoRouter).values(linked);
    const names = async (path: string) =>
      ((await (await testing.call(env, path, cookie)).json()) as JobEstimates).jobs.map(
        ({ name }) => name,
      );
    expect(await names(lite)).toEqual(expect.arrayContaining(["build", "e2e", "nightly"]));
    expect(await names(`/workspaces/${workspaceId}/job-estimates`)).toEqual([]);
    await db.delete(schema.repoRouter).where(eq(schema.repoRouter.workspaceId, workspaceId));

    // As the default router, it has every job that names none.
    await db.update(schema.workspace).set({ metadata: '{"defaultRouter":"lite"}' });
    const all = `/workspaces/${workspaceId}/job-estimates`;
    expect(await names(lite)).toEqual(expect.arrayContaining(["build", "e2e", "nightly"]));
    expect(await names(all)).toEqual(await names(lite));
    expect(await names(`${all}?router=standard`)).toEqual([]);
    await db.update(schema.workspace).set({ metadata: null });

    const { meta } = await db.run(
      historyQuery(workspaceId, { from: NOW - 30 * DAY_MS, to: NOW }, [8810]),
    );
    // A few rows a job: its own, its picks and the sorter.
    expect(meta.rows_read).toBeLessThan(count * 12);
  });

  test("reads quiet days together while keeping the latest pick of each day", async () => {
    const { workspaceId, cookie, db } = await routedWorkspace("quiet-days", 8839);
    const timing = schema.jobTiming;
    await db.run(sql`update ${timing} set completed_at = completed_at - ${DAY_MS},
      started_at = started_at - ${DAY_MS}
      where ${timing.installationId} = 8839 and ${timing.id} % 4 < 2`);
    const window = { from: NOW - 30 * DAY_MS, to: NOW };
    const middle = NOW - DAY_MS;
    const rows = (from: number, to: number) =>
      db.all(historyQuery(workspaceId, { from, to }, [8839]));
    const parts = [...(await rows(window.from, middle)), ...(await rows(middle, window.to))];
    const combined = await rows(window.from, window.to);
    expect(combined).toHaveLength(parts.length);
    expect(combined).toEqual(expect.arrayContaining(parts));
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
      const result = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, cookie);
      expect(result.status).toBe(200);
      expect(prepare.mock.calls.filter(([query]) => query.includes("as lane_labels"))).toHaveLength(
        1,
      );
    } finally {
      prepare.mockRestore();
    }
  });

  test("compares runners on jobs without picks, leaving zero medians out of the ratio", async () => {
    const { workspaceId, cookie, db } = await routedWorkspace("shared-jobs", 8825);
    const timing = schema.jobTiming;
    // Build ran on both, but in runs without a relay. Lint finished instantly on both.
    await db
      .update(timing)
      .set({
        runId: sql`${timing.runId} + 1000000`,
        machineId: sql`case when ${timing.runnerGroupName} = 'Default' then 'builder' end`,
      })
      .where(and(eq(timing.repositoryId, 8825), eq(timing.name, "build")));
    await db
      .update(timing)
      .set({ startedAt: sql`${timing.completedAt}` })
      .where(and(eq(timing.repositoryId, 8825), eq(timing.name, "lint")));
    const res = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, cookie);
    expect(res.status).toBe(200);
    const { jobs } = (await res.json()) as JobEstimates;
    expect(jobs.some(({ name }) => name === "build")).toBe(false);
    expect(jobs.find(({ name }) => name === "lint")!.steps.github!.ms).toBe(0);
    expect(jobs.find(({ name }) => name === "e2e")!.steps.machine).toMatchObject({
      basis: "speed",
      ms: 8 * MINUTE,
      sharedJobs: 3,
    });
  });

  // A workspace where e2e's runs had more relays, which got the same runner as its own.
  async function twinRelays(slug: string, installationId: number) {
    const { workspaceId, cookie, db } = await routedWorkspace(slug, installationId);
    const own = await db
      .select()
      .from(schema.routeDecision)
      .where(
        and(eq(schema.routeDecision.workspaceId, workspaceId), isNull(schema.routeDecision.router)),
      )
      .orderBy(desc(schema.routeDecision.id))
      .limit(6);
    const add = async (fields: Partial<Decision>, runs = own) => {
      const added: typeof own = [];
      for (const { id: _id, ...pick } of runs)
        added.push(
          ...(await db
            .insert(schema.routeDecision)
            .values({ ...pick, ...fields })
            .returning()),
        );
      return added;
    };
    const keep = (picks: typeof own, job: string) =>
      db.insert(schema.routeDecisionRelay).values(picks.map(({ id }) => ({ decisionId: id, job })));
    const read = async () => {
      const res = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, cookie);
      return ((await res.json()) as JobEstimates).jobs.find(({ name }) => name === "e2e");
    };
    return { own, add, keep, read };
  }

  test("leaves out what older picks that got the same runner don't agree on", async () => {
    const { add, read } = await twinRelays("twins", 8813);
    await add({ pickJobId: "twin-1", machine: [] });
    await add({ pickJobId: "twin-2", hosted: { depot: ["depot-ubuntu-24.04"] } });
    expect(Object.keys((await read())!.steps)).toEqual(["github"]);
    // Nor is it clear which order it walks once one of them asks for a router config.
    await add({ pickJobId: "twin-3", router: "lite" });
    expect(await read()).toBeUndefined();
  });

  test("goes by the job's own relay when several got the same runner", async () => {
    const { own, add, keep, read } = await twinRelays("own-relay", 8816);
    const twin = await add({ pickJobId: "twin-1", machine: [], router: "lite" });
    expect(await read()).toBeUndefined();
    await keep(twin, "relay-lint");
    await keep(own, "relay-e2e");
    expect(Object.keys((await read())!.steps)).toEqual(["machine", "github"]);
  });

  test("rules out a relay that wasn't there in the job's other runs", async () => {
    const { own, add, read } = await twinRelays("other-runs", 8820);
    await add({ pickJobId: "twin-1", machine: [], router: "lite" }, own.slice(0, 1));
    expect(Object.keys((await read())!.steps)).toEqual(["machine", "github"]);
  });

  test("counts the relays of the attempt a re-run job got its runner in", async () => {
    const { own, add, keep, read } = await twinRelays("rerun", 8821);
    await keep(own, "relay-browser");
    // The other relay failed and picked again, and e2e went back to its first attempt's runner.
    const [last] = own;
    const lint = { pickJobId: "twin-1", machine: [] };
    await keep(await add({ ...lint }, own), "relay-lint");
    await keep(await add({ ...lint, runAttempt: 2 }, [last!]), "relay-lint");
    await createDb(env.DB)
      .update(schema.jobTiming)
      .set({ runAttempt: 2 })
      .where(and(eq(schema.jobTiming.runId, last!.runId), eq(schema.jobTiming.name, "e2e")));
    expect(Object.keys((await read())!.steps)).toEqual(["github"]);
  });

  test("leaves out a relay that got another runner when the run was re-run", async () => {
    const { own, add, keep, read } = await twinRelays("full-rerun", 8822);
    await keep(own, "relay-browser");
    const lint = { pickJobId: "twin-1", router: "lite" };
    await keep(await add(lint), "relay-lint");
    const last = own.slice(0, 1);
    await keep(await add({ runAttempt: 2 }, last), "relay-browser");
    await keep(await add({ ...lint, runAttempt: 2, runner: "depot-x" }, last), "relay-lint");
    await createDb(env.DB)
      .update(schema.jobTiming)
      .set({ runAttempt: 2 })
      .where(and(eq(schema.jobTiming.runId, last[0]!.runId), eq(schema.jobTiming.name, "e2e")));
    expect(Object.keys((await read())!.steps)).toEqual(["machine", "github"]);
  });

  test("uses the Router page's setting for one job of a relay in a called workflow", async () => {
    const { workspaceId, cookie, db } = await routedWorkspace("called-batch", 8823);
    const steps = { steps: [{ key: "modal" }, { key: "github" }] };
    await testing.call(env, `/workspaces/${workspaceId}/runner-order`, cookie, steps, "PUT");
    const skipped = [{ key: "modal", reason: "sandbox_full" }];
    const picks = await db
      .update(schema.routeDecision)
      .set({ pickJobId: "pick:e2e", skipped })
      .where(
        sql`${schema.routeDecision.runId} in (select run_id from job_timing
          where repository_id = 8823 and name = 'e2e')`,
      )
      .returning();
    await db
      .insert(schema.routeDecisionRelay)
      .values(picks.map(({ id }) => ({ decisionId: id, job: "ci / relay-e2e" })));
    await db.insert(schema.autoJob).values({
      workspaceId,
      repositoryId: 8823,
      repository: "acme/called-batch",
      workflowPath: ".github/workflows/ci.yml",
      workflow: "CI",
      relayJob: "relay-e2e",
      size: 8,
      lastSeenAt: new Date(),
    });
    const res = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, cookie);
    const { jobs } = (await res.json()) as JobEstimates;
    expect(jobs.find(({ name }) => name === "e2e")!.steps.modal!.runner).toBe("Modal 8 vCPU");
  });

  test("finds a job's entry in a relay that routed several, in older picks too", async () => {
    const { add, read } = await twinRelays("batch-relay", 8818);
    await add({ pickJobId: "twin:lint", router: "lite" });
    // Its jobs never go to a machine.
    await add({ pickJobId: "twin:e2e" });
    expect(Object.keys((await read())!.steps)).toEqual(["github"]);
  });

  test("still answers before the relays' table is there", async () => {
    const { add, read } = await twinRelays("no-table", 8819);
    await add({ pickJobId: "twin-1", machine: [] });
    await env.DB.prepare("alter table route_decision_relay rename to not_yet").run();
    try {
      expect(Object.keys((await read())!.steps)).toEqual(["github"]);
    } finally {
      await env.DB.prepare("alter table not_yet rename to route_decision_relay").run();
    }
  });

  test.skipIf(testing.onPostgres)(
    "never reads the whole decisions table, whatever its statistics say",
    async () => {
      const { add, read } = await twinRelays("plans", 8824);
      // The two relays differ, so the job's earlier runs are read too.
      await add({ pickJobId: "twin-1", machine: [] });
      // Statistics from when the table was small make a full read look cheap.
      await env.DB.exec("analyze");
      await env.DB.exec(
        "update sqlite_stat1 set stat = '10 10 10 1 1' where idx = 'route_decision_pick_idx'",
      );
      await env.DB.exec("analyze sqlite_schema");
      const prepare = vi.spyOn(env.DB, "prepare");
      try {
        expect(await read()).toBeDefined();
        const queries = new Set(prepare.mock.calls.map(([query]) => query));
        const plans = new Map<string, string[]>();
        for (const query of queries) {
          if (!query.includes("route_decision")) continue;
          const plan = await env.DB.prepare(`explain query plan ${query}`)
            .bind(...(query.match(/\?/g) ?? []).map(() => null))
            .all<{ detail: string }>();
          plans.set(
            query,
            plan.results.map(({ detail }) => detail),
          );
        }
        expect([...plans.keys()].some((query) => query.includes("as run cross join"))).toBe(true);
        expect([...plans.values()].flat()).not.toContainEqual(
          expect.stringMatching(/^SCAN (route_decision|route_decision_relay|d|a)\b/),
        );
      } finally {
        prepare.mockRestore();
        await env.DB.exec("delete from sqlite_stat1");
        await env.DB.exec("analyze sqlite_schema");
      }
    },
  );

  test("estimates a sandbox step from the runs there", async () => {
    const { workspaceId, cookie, db } = await routedWorkspace("sandboxed", 8814);
    const mine = eq(schema.routeDecision.workspaceId, workspaceId);
    for (const pick of await db.select().from(schema.routeDecision).where(mine)) {
      if (pick.step !== "machine") continue;
      const label = `relayrunner-modal-4cpu-${String(pick.runId).padStart(8, "0")}`;
      await db
        .update(schema.routeDecision)
        .set({ step: "modal", runner: label })
        .where(eq(schema.routeDecision.id, pick.id));
      await db
        .update(schema.jobTiming)
        .set({ labels: [label] })
        .where(eq(schema.jobTiming.id, pick.runId));
    }
    await testing.call(
      env,
      `/workspaces/${workspaceId}/runner-order`,
      cookie,
      { steps: [{ key: "modal" }, { key: "github" }] },
      "PUT",
    );
    const res = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, cookie);
    const { jobs } = (await res.json()) as JobEstimates;
    expect(jobs.find(({ name }) => name === "lint")!.steps.modal).toMatchObject({
      runner: "Modal 4 vCPU",
      basis: "runs",
      ms: 4 * MINUTE,
    });
  });

  test("doesn't take a sandbox step that was off for one the relay names", async () => {
    const { workspaceId, cookie, db } = await routedWorkspace("sandbox-off", 8815);
    const mine = eq(schema.routeDecision.workspaceId, workspaceId);
    const steps = { steps: [{ key: "modal" }, { key: "github" }] };
    await testing.call(env, `/workspaces/${workspaceId}/runner-order`, cookie, steps, "PUT");
    const modal = async (reason: string) => {
      await db
        .update(schema.routeDecision)
        .set({ skipped: [{ key: "modal", reason }] })
        .where(mine);
      const res = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, cookie);
      const { jobs } = (await res.json()) as JobEstimates;
      return jobs.find(({ name }) => name === "e2e")!.steps.modal;
    };
    expect(await modal("sandbox_full")).toBeDefined();
    expect(await modal("turned_off")).toBeUndefined();
    expect(await modal("not_configured")).toBeUndefined();
  });

  test("follows the order it's asked about", async () => {
    const { workspaceId, cookie } = await routedWorkspace("reordered", 8811);
    const saved = await testing.call(
      env,
      `/workspaces/${workspaceId}/runner-order`,
      cookie,
      { steps: [{ key: "github" }, { key: "machine" }] },
      "PUT",
    );
    expect(saved.status).toBe(200);
    const res = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, cookie);
    const { order, alternatives } = (await res.json()) as JobEstimates;
    expect(order).toEqual(["github", "machine"]);
    // Half of GitHub's runs came after a full machine had passed them on: those stay.
    expect(alternatives).toHaveLength(1);
    expect(alternatives[0]!.first).toBe("machine");
    expect(alternatives[0]!.runs).toBeGreaterThan(0);
    expect(alternatives[0]!.runs).toBeLessThan(30);
    expect(alternatives[0]!.usdSaved).toBeGreaterThan(0);
  });

  test("answers no jobs for a workspace that routed nothing", async () => {
    const { cookie: signedIn } = await testing.signIn(env);
    const { workspace, cookie } = await testing.createWorkspace(env, signedIn, "idle", "idle");
    const res = await testing.call(env, `/workspaces/${workspace.id}/job-estimates`, cookie);
    expect(await res.json()).toMatchObject({ jobs: [], alternatives: [] });
  });

  test("is for the workspace's members", async () => {
    const { workspaceId } = await routedWorkspace("private", 8812);
    const { cookie: stranger } = await testing.signIn(env);
    const res = await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, stranger);
    expect([403, 404]).toContain(res.status);
    expect((await testing.call(env, `/workspaces/${workspaceId}/job-estimates`, "")).status).toBe(
      401,
    );
  });
});
