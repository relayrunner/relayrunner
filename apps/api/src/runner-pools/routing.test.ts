import { toWebhookMessage } from "@relayrunner/github-webhooks";
import { relayInputs } from "@relayrunner/runner-order";
import { describe, expect, test, vi } from "vitest";
import { app } from "../app.ts";
import { createDb } from "../db/index.ts";
import { Router, type PickedJob } from "../durable-objects/router.ts";
import { memoryState } from "../durable-objects/test-state.ts";
import { upsertRepositories } from "../github/repositories.ts";
import {
  getOrgRunnerGroup,
  listRunnerGroupRepositoryIds,
  type RunnerGroup,
} from "../github/runners-api.ts";
import { releaseRouteHolds } from "../ingest/webhook-queue.ts";
import { newRouteId } from "../routing/routing.ts";
import { HOLD_MS } from "../routing/running-limits.ts";
import { call, createTestEnv, createWorkspace, signIn } from "../testing.ts";
import { installTestLink } from "./test-link.ts";

vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "fixture",
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  getOrgRunnerGroup: vi.fn(),
  listRunnerGroupRepositoryIds: vi.fn(),
}));

const path = "/runner-pools";
const repo = { id: 501, fullName: "acme/api", private: true };
const group: RunnerGroup = {
  id: 71,
  name: "Builds",
  visibility: "selected",
  restrictedToWorkflows: false,
  allowsPublicRepositories: false,
};
const readGroup = vi.mocked(getOrgRunnerGroup);
const selectedRepos = vi.mocked(listRunnerGroupRepositoryIds);
const fallback = { step: "github", runner: "ubuntu-latest" };

const modes = ["default", "link"] as const;
const routeTest = test.each(modes);

async function setup(mode: (typeof modes)[number], slots = 1) {
  readGroup.mockReset().mockResolvedValue(group);
  selectedRepos.mockReset().mockResolvedValue([repo.id]);
  const env = await createTestEnv();
  const restartLink = mode === "link" ? installTestLink(env) : undefined;
  const db = createDb(env.DB);
  const user = await signIn(env);
  const { workspace, cookie } = await createWorkspace(env, user.cookie, "Acme", "acme");
  const { installationId } = workspace;
  await upsertRepositories(db, installationId, [repo], new Date());
  const response = await call(env, path, cookie, {
    name: "Linux",
    slots,
    ...(mode === "link" && { coordination: mode }),
    routing: { repositoryId: repo.id, runnerGroupId: group.id },
  });
  expect(response.status).toBe(201);
  const { id, token, routing } = (await response.json()) as {
    id: string;
    token: string;
    routing: { label: string };
  };
  expect(routing.label).toBe(`rr-scale-${id}`);

  const { ctx } = memoryState();
  const restart = () => new Router(ctx as never, env);
  let runId = 9000;
  const job = (overrides: Partial<PickedJob> = {}): PickedJob => ({
    workspaceId: workspace.id,
    installationId,
    repositoryId: repo.id,
    repo: repo.fullName,
    private: true,
    startedBy: null,
    triggeredBy: null,
    runId: ++runId,
    runAttempt: 1,
    routeId: newRouteId(),
    ...relayInputs({ machine: [routing.label], github: [fallback.runner] }),
    ...overrides,
  });
  let observedAt = 0;
  async function report(assigned = 0, status = "ready") {
    observedAt = Math.max(observedAt + 1, Date.now() - 1000);
    const result = await app.request(
      `/api${path}/${id}/status`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          observedAt: new Date(observedAt),
          status,
          ...(status === "ready" && { capacity: { slots, assigned, running: 0 } }),
        }),
      },
      env,
    );
    expect(result.status).toBe(204);
  }
  async function view() {
    const result = await call(env, path, cookie);
    expect(result.status).toBe(200);
    return ((await result.json()) as { pools: unknown[] }).pools[0];
  }
  async function complete(pick: PickedJob) {
    const message = toWebhookMessage("workflow_run", crypto.randomUUID(), {
      action: "completed",
      installation: { id: pick.installationId },
      repository: { id: pick.repositoryId, full_name: pick.repo },
      workflow_run: { id: pick.runId, run_attempt: pick.runAttempt },
    });
    if (message?.event !== "workflow_run") throw new Error("Invalid run fixture");
    await releaseRouteHolds(env, db, message);
  }
  return {
    env,
    restartLink,
    router: restart(),
    restart,
    job,
    report,
    view,
    complete,
    makePublic: () =>
      upsertRepositories(db, installationId, [{ ...repo, private: false }], new Date()),
    machine: { step: "machine", runner: routing.label },
  };
}

routeTest("only one pick can take the cold pool's last slot (%s)", async (mode) => {
  const { router, job, report, view, machine } = await setup(mode);
  await report();
  const picks = await Promise.all([router.route(job()), router.route(job())]);
  expect(picks).toContainEqual(expect.objectContaining(machine));
  expect(picks).toContainEqual(expect.objectContaining(fallback));
  expect(await view()).toMatchObject({ held: 1, available: 0 });
});

routeTest("holds survive restarts and external assignments (%s)", async (mode) => {
  const { router, restart, job, report, view, machine } = await setup(mode, 2);
  await report();
  const pick = job();
  const first = await router.route(pick);
  expect(first).toMatchObject(machine);
  const restarted = restart();
  expect(await restarted.route(pick)).toEqual(first);
  expect(await view()).toMatchObject({ held: 1, available: 1 });
  await report(1);
  expect(await view()).toMatchObject({ held: 1, available: 0 });
  expect(await restarted.route(job())).toMatchObject(fallback);
  await report(0);
  expect(await view()).toMatchObject({ held: 1, available: 1 });
  expect(await restarted.route(job())).toMatchObject(machine);
});

routeTest("completion releases only the matching run attempt (%s)", async (mode) => {
  const { router, job, report, view, complete, machine } = await setup(mode, 2);
  await report();
  const first = job();
  const retry = job({ runId: first.runId, runAttempt: 2 });
  expect(await router.route(first)).toMatchObject(machine);
  expect(await router.route(retry)).toMatchObject(machine);
  expect(await view()).toMatchObject({ held: 2, available: 0 });
  await complete({ ...first, repositoryId: 502, repo: "acme/other" });
  await complete({ ...first, installationId: first.installationId + 1 });
  expect(await view()).toMatchObject({ held: 2, available: 0 });
  await complete(first);
  await complete(first);
  expect(await view()).toMatchObject({ held: 1, available: 1 });
  await complete(retry);
  expect(await view()).toMatchObject({ held: 0, available: 2 });
});

routeTest("pools require a private repo and the exact label (%s)", async (mode) => {
  const { router, job, report, view, machine } = await setup(mode);
  await report();
  for (const pick of [
    job({ private: false }),
    job({ repositoryId: 502, repo: "acme/other" }),
    job({ machine: ["self-hosted"] }),
    job({ machine: [machine.runner, "linux"] }),
  ]) {
    expect(await router.route(pick)).toMatchObject(fallback);
  }
  const publicJob = job({ private: false, machine: [], github: [machine.runner] });
  expect(await router.route(publicJob)).toMatchObject({ runner: null });
  expect(await view()).toMatchObject({ held: 0, available: 1 });
});

routeTest("a repo made public during group checks loses access (%s)", async (mode) => {
  const { router, job, report, view, makePublic } = await setup(mode);
  await report();
  readGroup.mockImplementationOnce(async () => {
    await makePublic();
    return group;
  });
  expect(await router.route(job())).toMatchObject(fallback);
  expect(await view()).toMatchObject({ held: 0, available: 1 });
});

describe.each(modes)("%s runner group access", (mode) => {
  test.each([
    [
      "public access",
      () => readGroup.mockResolvedValue({ ...group, allowsPublicRepositories: true }),
    ],
    [
      "workflow restrictions",
      () => readGroup.mockResolvedValue({ ...group, restrictedToWorkflows: true }),
    ],
    ["all repositories", () => readGroup.mockResolvedValue({ ...group, visibility: "all" })],
    ["removed repository", () => selectedRepos.mockResolvedValue([])],
    ["group lookup failure", () => readGroup.mockRejectedValue(new Error("group unavailable"))],
    [
      "repository lookup failure",
      () => selectedRepos.mockRejectedValue(new Error("repositories unavailable")),
    ],
  ] as const)("falls back after a runner group change or error: %s", async (_, change) => {
    const { router, job, report, view } = await setup(mode);
    await report();
    change();
    expect(await router.route(job())).toMatchObject(fallback);
    expect(await view()).toMatchObject({ held: 0, available: 1 });
  });
});

routeTest("pools without fresh free capacity fall back (%s)", async (mode) => {
  const { router, job, report, view } = await setup(mode);
  expect(await router.route(job())).toMatchObject(fallback);
  for (const status of ["unavailable", "unknown", "ready"]) {
    await report(1, status);
    expect(await router.route(job())).toMatchObject(fallback);
  }
  await report();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 90_000);
    expect(await router.route(job())).toMatchObject(fallback);
    expect(await view()).toMatchObject({ status: "unknown", held: 0, available: 0 });
  } finally {
    vi.useRealTimers();
  }
});

routeTest("a hold expires even while reports continue (%s)", async (mode) => {
  const { router, job, report, view, machine } = await setup(mode);
  await report();
  expect(await router.route(job())).toMatchObject(machine);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + HOLD_MS);
    await report();
    expect(await view()).toMatchObject({ held: 0, available: 1 });
    expect(await router.route(job())).toMatchObject(machine);
  } finally {
    vi.useRealTimers();
  }
});

test("a restarted link keeps its report and holds until the matching run finishes", async () => {
  const { router, restartLink, job, report, view, complete, machine } = await setup("link");
  await report();
  const first = job();
  expect(await router.route(first)).toMatchObject(machine);
  restartLink!();
  expect(await view()).toMatchObject({ status: "ready", held: 1, available: 0 });
  expect(await router.route(job())).toMatchObject(fallback);
  await complete(first);
  expect(await router.route(job())).toMatchObject(machine);
});

test("an unreachable link falls back without reserving a slot", async () => {
  const { env, router, job, report, view } = await setup("link");
  await report();
  const outage = vi.spyOn(env.RUNNER_POOL_LINK, "getByName").mockImplementation(() => {
    throw new Error("Link unavailable");
  });
  try {
    expect(await router.route(job())).toMatchObject(fallback);
    expect(outage).toHaveBeenCalled();
  } finally {
    outage.mockRestore();
  }
  expect(await view()).toMatchObject({ held: 0, available: 1 });
});
