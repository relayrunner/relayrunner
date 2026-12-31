import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createDb, schema } from "../db/index.ts";
import { createTestEnv } from "../testing.ts";

// The installation `runner` belongs to.
const install = (env: Env) =>
  createDb(env.DB)
    .insert(schema.githubInstallation)
    .values({ id: 7, accountId: 7, accountLogin: "leonel", accountType: "User" });

// GitHub as the machine's runner sees it: tests set the answers.
const github = vi.hoisted(() => ({
  jobStatus: vi.fn(),
  jobRunner: vi.fn(),
  runnerOnline: vi.fn(),
  runnerBusy: vi.fn(),
  deleteRunner: vi.fn(),
}));
// The machine events MachineLink logs to Activity.
const activity = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("../reports/activity.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reports/activity.ts")>()),
  recordMachineEvent: activity.record,
}));
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobStatus: github.jobStatus,
  workflowJobRunner: github.jobRunner,
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  runnerOnline: github.runnerOnline,
  runnerBusy: github.runnerBusy,
  deleteRunner: github.deleteRunner,
}));

// The runner minted for a job sent to the machine: tests can act while it's minted.
const minting = vi.hoisted(() => ({ during: vi.fn() }));
vi.mock("../routing/machine-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/machine-runner.ts")>()),
  mintMachineRunner: async () => {
    await minting.during();
    return {
      jit: { runnerId: 99, encodedJitConfig: "jit" },
      scope: { kind: "repo", repo: "leonel/cabal" },
    };
  },
}));
vi.mock("../github/workspace-token.ts", () => ({
  workspaceInstallationToken: async () => "ghs_test",
}));
vi.mock("../reports/run-job.ts", () => ({ runJob: async () => undefined }));

const { ROUTE_TTL_MS } = await import("../routing/routing.ts");
const { MachineLink, CLAIM_CHECK_MS, CONNECT_WITHIN_MS, STOP_WAIT_MS } =
  await import("./machine-link.ts");
const { setMachinePaused } = await import("../machines/machines.ts");

function memoryCtx() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => structuredClone(data.get(key)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === "string") data.set(key, structuredClone(value));
      else for (const [k, v] of Object.entries(key)) data.set(k, structuredClone(v));
    },
    delete: async (keys: string | string[]) => {
      for (const key of [keys].flat()) data.delete(key);
    },
    list: async ({ prefix = "" }: { prefix?: string } = {}) =>
      new Map([...data].filter(([key]) => key.startsWith(prefix))),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
  };
  return { data, alarm: () => alarm, ctx: { storage, getWebSockets: () => [] } };
}

const runner = {
  machineId: "m1",
  installationId: 7,
  repo: "leonel/cabal",
  id: 99,
  scope: { kind: "repo", repo: "leonel/cabal" },
};
const sent = (rest: object = {}) => ({
  workspaceId: "w1",
  jobId: 42,
  sentAt: Date.now() - 120_000,
  runner,
  checkAt: Date.now() - 1,
  ...rest,
});

describe("MachineLink: jobs that never reach their runner", () => {
  let state: ReturnType<typeof memoryCtx>;
  let link: InstanceType<typeof MachineLink>;
  let env: Env;
  const requeueSent = vi.fn();

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    github.jobStatus.mockReset().mockResolvedValue("queued");
    github.runnerOnline.mockReset().mockResolvedValue(false);
    github.deleteRunner.mockReset().mockResolvedValue(undefined);
    requeueSent.mockReset();
    env = {
      ...(await createTestEnv()),
      ROUTER: { getByName: () => ({ requeueSent }) },
    } as unknown as Env;
    await install(env);
    state = memoryCtx();
    link = new MachineLink(state.ctx as never, env);
  });

  test("a queued job whose runner isn't connected goes back to the Router", async () => {
    state.data.set("sent:r1", sent());
    state.data.set("hold:r1", { routeId: "r1" });
    await link.alarm();
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", runner.scope, 99);
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1", { removed: false });
    // Kept to tell the CLI to stop the runner, since it's offline.
    expect([...state.data.keys()]).toEqual(["gone:r1"]);
  });

  test("removing the machine moves a queued job, even while its runner is connected", async () => {
    github.runnerOnline.mockResolvedValue(true);
    state.data.set("sent:r1", sent({ checkAt: undefined, claimAt: Date.now() + 60_000 }));
    await link.revoke();
    expect(state.alarm()).toBeLessThanOrEqual(Date.now());
    await link.alarm();
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", runner.scope, 99);
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1", { removed: true });
  });

  test("a removal during a job's check isn't lost", async () => {
    github.runnerOnline.mockResolvedValue(true);
    github.jobRunner.mockImplementationOnce(async () => {
      await link.revoke();
      return { status: "queued", runnerName: null, runnerId: null };
    });
    state.data.set("sent:r1", sent({ checkAt: undefined, claimAt: Date.now() - 1 }));
    await link.alarm();
    // The check under way keeps the one the removal asked for, which comes next.
    expect(state.alarm()).toBeLessThanOrEqual(Date.now());
    await link.alarm();
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1", { removed: true });
  });

  test("removing the machine leaves a job that started to its CLI", async () => {
    github.jobStatus.mockResolvedValue("in_progress");
    state.data.set("sent:r1", sent({ checkAt: undefined }));
    await link.revoke();
    await link.alarm();
    expect(github.deleteRunner).not.toHaveBeenCalled();
    expect(requeueSent).not.toHaveBeenCalled();
  });

  test("removing a machine with no jobs sets no alarm", async () => {
    await link.revoke();
    expect(state.alarm()).toBeNull();
  });

  test("a runner counts as connecting until checkClaim had time to send its job elsewhere", async () => {
    const connecting = (rest: object) => {
      state.data.set("sent:r1", sent(rest));
      return link.connecting("r1", 42);
    };
    const ago = (ms: number) => ({ sentAt: Date.now() - ms });
    expect(await connecting(ago(CONNECT_WITHIN_MS + CLAIM_CHECK_MS))).toBe(true);
    expect(await connecting(ago(CONNECT_WITHIN_MS + 2 * CLAIM_CHECK_MS))).toBe(false);
    expect(await connecting({ jobId: 43 })).toBe(false);
    expect(await connecting({ ended: true })).toBe(false);
    expect(await connecting({ runnerGone: true })).toBe(false);
  });

  test("a job being registered or handed back counts as here only while it is", async () => {
    const registering = (at: number) => ({ at, machineId: "m1", installationId: 7 });
    const connecting = (marker: object) => {
      state.data.set("sent:r1", { workspaceId: "w1", jobId: 42, ...marker });
      return link.connecting("r1", 42);
    };
    expect(await connecting({ registering: registering(Date.now()) })).toBe(true);
    expect(await connecting({ registering: registering(0) })).toBe(false);
    expect(await connecting(sent({ returning: true }))).toBe(false);
    expect(await link.stillSent("r1", 42)).toBe(false);
  });

  test("a runner still connected to GitHub keeps the job", async () => {
    github.runnerOnline.mockResolvedValue(true);
    state.data.set("sent:r1", sent());
    await link.alarm();
    expect(requeueSent).not.toHaveBeenCalled();
    expect(state.data.get("sent:r1")).toMatchObject({ jobId: 42, checkAt: undefined });
  });

  test("a runner the machine says is over isn't asked about", async () => {
    state.data.set("sent:r1", sent({ runnerGone: true }));
    await link.alarm();
    expect(github.runnerOnline).not.toHaveBeenCalled();
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1", { removed: false });
  });

  test("a job that started stays where it is", async () => {
    github.jobStatus.mockResolvedValue("in_progress");
    state.data.set("sent:r1", sent({ runnerGone: true }));
    await link.alarm();
    expect(github.deleteRunner).not.toHaveBeenCalled();
    expect(requeueSent).not.toHaveBeenCalled();
    expect(state.data.has("sent:r1")).toBe(false);
  });

  test("a runner GitHub won't remove may have just taken the job: look again later", async () => {
    github.deleteRunner.mockRejectedValue(new Error("DELETE failed with 422"));
    state.data.set("sent:r1", sent());
    await link.alarm();
    expect(requeueSent).not.toHaveBeenCalled();
    const kept = state.data.get("sent:r1") as { checkAt: number };
    expect(kept.checkAt).toBeGreaterThan(Date.now());
    expect(state.alarm()).toBe(kept.checkAt);
  });

  test("a job GitHub can't answer about isn't checked again once its org uninstalled", async () => {
    github.jobStatus.mockRejectedValue(new Error("access_tokens failed with 404"));
    state.data.set("sent:r1", sent());
    await link.alarm();
    // Still installed: GitHub may answer next time.
    expect(state.data.get("sent:r1")).toHaveProperty("checkAt", expect.any(Number));

    await createDb(env.DB).update(schema.githubInstallation).set({ uninstalledAt: new Date() });
    state.data.set("sent:r1", sent());
    await link.alarm();
    expect(state.data.get("sent:r1")).toMatchObject({ jobId: 42, checkAt: undefined });
    expect(requeueSent).not.toHaveBeenCalled();
  });

  test("a job too old to still be queued isn't checked again when GitHub can't say", async () => {
    github.jobStatus.mockRejectedValue(new Error("GET failed with 404"));
    state.data.set("sent:r1", sent({ sentAt: Date.now() - ROUTE_TTL_MS - 1 }));
    await link.alarm();
    expect(state.data.get("sent:r1")).toMatchObject({ checkAt: undefined });
  });

  test("a job from an org that reinstalled is checked", async () => {
    await createDb(env.DB).delete(schema.githubInstallation);
    await install(env);
    state.data.set("sent:r1", sent());
    await link.alarm();
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1", { removed: false });
  });

  test("a job queued again keeps the runner that's there, and is checked on", async () => {
    state.data.set("sent:r1", sent({ checkAt: undefined }));
    expect(await link.stillSent("r1", 42)).toBe(true);
    expect(github.deleteRunner).not.toHaveBeenCalled();
    const { claimAt } = state.data.get("sent:r1") as { claimAt: number };
    expect(claimAt).toBeGreaterThan(Date.now());
    expect(state.alarm()).toBe(claimAt);
    // The runner is over, or was for another job.
    expect(await link.stillSent("r2", 42)).toBe(false);
    expect(await link.stillSent("r1", 43)).toBe(false);
  });

  test("a job queued again after its runner was stopped or finished needs another", async () => {
    for (const over of [{ ended: true }, { runnerGone: true }]) {
      state.data.set("sent:r1", sent({ checkAt: undefined, ...over }));
      expect(await link.stillSent("r1", 42)).toBe(false);
    }
    // Over, so there's nothing for the CLI to stop.
    await link.forgetSent("r1");
    expect([...state.data.keys()]).toEqual([]);
    state.data.set("sent:r1", sent({ ended: true }));
    await link.forgetSent("r1");
    expect([...state.data.keys()]).toEqual(["gone:r1"]);
  });

  test("a check that began before the job was sent again keeps its new runner", async () => {
    const again = sent({ runner: { ...runner, id: 100 }, checkAt: undefined });
    for (const status of ["waiting", "queued"]) {
      github.jobStatus.mockImplementation(async () => {
        state.data.set("sent:r1", again);
        return status;
      });
      state.data.set("sent:r1", sent({ runnerGone: true }));
      await link.alarm();
      expect(state.data.get("sent:r1")).toEqual(again);
    }
    expect(requeueSent).not.toHaveBeenCalled();
  });

  test("a check that isn't due waits for its time", async () => {
    const checkAt = Date.now() + 30_000;
    state.data.set("sent:r1", sent({ checkAt }));
    await link.alarm();
    expect(github.jobStatus).not.toHaveBeenCalled();
    expect(state.alarm()).toBe(checkAt);
  });
});

describe("MachineLink: runners whose job went elsewhere", () => {
  let state: ReturnType<typeof memoryCtx>;
  let link: InstanceType<typeof MachineLink>;
  let env: Env;
  const watching = (rest: object = {}) =>
    sent({ checkAt: undefined, claimAt: Date.now() - 1, ...rest });

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    github.jobRunner.mockReset();
    github.runnerBusy.mockReset().mockResolvedValue(false);
    github.deleteRunner.mockReset().mockResolvedValue(undefined);
    env = (await createTestEnv()) as unknown as Env;
    await install(env);
    state = memoryCtx();
    link = new MachineLink(state.ctx as never, env);
  });

  test("a job still queued is looked at again later", async () => {
    github.jobRunner.mockResolvedValue({ status: "queued", runnerName: null, runnerId: null });
    state.data.set("sent:r1", watching());
    await link.alarm();
    expect(github.deleteRunner).not.toHaveBeenCalled();
    const kept = state.data.get("sent:r1") as { claimAt: number };
    expect(kept.claimAt).toBeGreaterThan(Date.now() + CLAIM_CHECK_MS - 1_000);
    expect(state.alarm()).toBe(kept.claimAt);
  });

  test("a job its own runner took stops the checks", async () => {
    github.jobRunner.mockResolvedValue({
      status: "in_progress",
      runnerName: "mac-r1",
      runnerId: 99,
    });
    state.data.set("sent:r1", watching());
    await link.alarm();
    expect(github.deleteRunner).not.toHaveBeenCalled();
    expect(state.data.get("sent:r1")).toMatchObject({ jobId: 42, claimAt: undefined });
    expect(state.alarm()).toBeNull();
  });

  test("a job another runner took removes the idle runner", async () => {
    github.jobRunner.mockResolvedValue({
      status: "completed",
      runnerName: "relayrunner-move-42",
      runnerId: 500,
    });
    state.data.set("sent:r1", watching());
    await link.alarm();
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", runner.scope, 99);
    expect(state.data.get("sent:r1")).toMatchObject({ claimAt: undefined });
  });

  test("a job cancelled before any runner took it removes the idle runner", async () => {
    github.jobRunner.mockResolvedValue({ status: "completed", runnerName: null, runnerId: null });
    state.data.set("sent:r1", watching());
    await link.alarm();
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", runner.scope, 99);
  });

  test("a runner busy with another job on its label is left alone", async () => {
    github.jobRunner.mockResolvedValue({ status: "in_progress", runnerName: "other", runnerId: 7 });
    github.runnerBusy.mockResolvedValue(true);
    state.data.set("sent:r1", watching());
    await link.alarm();
    expect(github.deleteRunner).not.toHaveBeenCalled();
    expect(state.data.get("sent:r1")).toMatchObject({ claimAt: undefined });
  });

  test("a check GitHub couldn't answer is tried again later", async () => {
    github.jobRunner.mockRejectedValue(new Error("GitHub is down"));
    state.data.set("sent:r1", watching());
    await link.alarm();
    const kept = state.data.get("sent:r1") as { claimAt: number };
    expect(kept.claimAt).toBeGreaterThan(Date.now());
    expect(state.alarm()).toBe(kept.claimAt);
  });

  test("a check GitHub can't answer stops once the org uninstalled", async () => {
    github.jobRunner.mockRejectedValue(new Error("access_tokens failed with 404"));
    await createDb(env.DB).update(schema.githubInstallation).set({ uninstalledAt: new Date() });
    state.data.set("sent:r1", watching());
    await link.alarm();
    expect(state.data.get("sent:r1")).toMatchObject({ jobId: 42, claimAt: undefined });
    expect(state.alarm()).toBeNull();
  });
});

describe("MachineLink: jobs waiting for a slot", () => {
  const socket = (hearsWaiting?: boolean) => ({
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    deserializeAttachment: () => ({
      machineId: "m1",
      connectedAt: Date.now(),
      lastHeardAt: Date.now(),
      hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0", slots: 2, hearsWaiting },
    }),
  });

  async function linkWith(ws: ReturnType<typeof socket>) {
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => [ws] };
    return { state, link: new MachineLink(ctx as never, (await createTestEnv()) as never) };
  }

  const jobs = (...since: number[]) => since.map((at) => ({ repo: "acme/app", since: at }));
  const frames = (ws: ReturnType<typeof socket>) =>
    ws.send.mock.calls.map(([frame]) => JSON.parse(frame as string));

  test("the CLI hears the total over every workspace, down to 0", async () => {
    const ws = socket(true);
    const { state, link } = await linkWith(ws);
    await link.setWaiting("w1", jobs(3, 1));
    await link.setWaiting("w2", jobs(2));
    await link.setWaiting("w1", []);
    expect(frames(ws).map((frame) => frame.jobs)).toEqual([2, 3, 1]);
    // Longest waiting first, over both workspaces.
    expect(frames(ws)[1].queue.map((queued: { since: number }) => queued.since)).toEqual([1, 2, 3]);
    expect([...state.data.keys()]).toEqual(["waiting:w2"]);
  });

  test("the CLI hears jobs that went elsewhere in the last hour", async () => {
    const ws = socket(true);
    const { state, link } = await linkWith(ws);
    const now = Date.now();
    state.data.set("spilled", [now - 2 * 60 * 60_000, now - 60_000]);
    await link.spilled(now);
    expect(frames(ws).at(-1)).toMatchObject({ jobs: 0, queue: [], spilled: [now - 60_000, now] });
    expect(state.data.get("spilled")).toEqual([now - 60_000, now]);
  });

  test("a CLI that doesn't read waiting isn't told", async () => {
    const ws = socket();
    const { link } = await linkWith(ws);
    await link.setWaiting("w1", jobs(1, 2));
    await link.spilled(Date.now());
    expect(ws.send).not.toHaveBeenCalled();
  });
});

describe("MachineLink: workspaces that skip the machine", () => {
  const socket = (hearsSkipped?: boolean) => ({
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    deserializeAttachment: () => ({
      machineId: "m1",
      connectedAt: Date.now(),
      lastHeardAt: Date.now(),
      hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0", hearsSkipped },
    }),
  });

  async function linkWith(ws: ReturnType<typeof socket>) {
    const env = await createTestEnv();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'Acme', 'acme', ?1)",
      "insert into workspace (id, name, slug, created_at) values ('w2', 'Left', 'left', ?1)",
      `insert into "user" (id, name, email, email_verified, created_at, updated_at) values ('u1', 'Pat', 'p@example.com', true, ?1, ?1)`,
      "insert into machine (id, user_id, name, os, arch, source, sharing, created_at, updated_at) values ('m1', 'u1', 'studio', 'macos', 'arm64', 'connect', 'only_me', ?1, ?1)",
      "insert into machine_workspace (machine_id, workspace_id, created_at) values ('m1', 'w1', ?1)",
    ])
      await env.DB.prepare(sql).bind(now).run();
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => [ws] };
    return { state, link: new MachineLink(ctx as never, env as never) };
  }

  const frames = (ws: ReturnType<typeof socket>) =>
    ws.send.mock.calls.map(([frame]) => JSON.parse(frame as string));
  const diskFull = { cause: "disk_full" as const, failures: 1, retryAt: 42 };

  test("the CLI hears each workspace by name, down to none", async () => {
    const ws = socket(true);
    const { link } = await linkWith(ws);
    await link.setSkipped("m1", "w1", diskFull);
    await link.setSkipped("m1", "w1", null);
    expect(frames(ws)).toEqual([
      { v: 1, type: "skipped", skipped: [{ workspace: "Acme", ...diskFull }] },
      { v: 1, type: "skipped", skipped: [] },
    ]);
  });

  test("a workspace the machine left doesn't count", async () => {
    const { link } = await linkWith(socket(true));
    await link.setSkipped("m1", "w2", diskFull);
    expect(await link.skipped("m1")).toEqual([]);
  });

  test("a CLI that doesn't read skipped isn't told", async () => {
    const ws = socket();
    const { link } = await linkWith(ws);
    await link.setSkipped("m1", "w1", diskFull);
    expect(ws.send).not.toHaveBeenCalled();
    expect(await link.skipped("m1")).toEqual([{ workspace: "Acme", ...diskFull }]);
  });
});

describe("MachineLink: sockets the gateway closed", () => {
  // A socket whose machine never answers a close: it stays listed, as Cloudflare keeps it.
  function socket(lastHeardAt: number) {
    let session: object = {
      machineId: "m1",
      connectedAt: lastHeardAt,
      lastHeardAt,
      hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0" },
    };
    return {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      deserializeAttachment: () => structuredClone(session),
      serializeAttachment: (next: object) => {
        session = structuredClone(next);
      },
    };
  }
  type Socket = ReturnType<typeof socket>;

  async function linkWith(sockets: Socket[]) {
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => sockets };
    return new MachineLink(ctx as never, (await createTestEnv()) as never);
  }
  const reasons = () =>
    activity.record.mock.calls.map(
      ([, , event]) => (event as { data: { reason?: string } }).data.reason,
    );

  beforeEach(() => {
    activity.record.mockReset();
  });

  test("a silent socket is logged as stopped responding once, however often the alarm runs", async () => {
    const ws = socket(Date.now() - 120_000);
    const link = await linkWith([ws]);
    await link.alarm();
    await link.alarm();
    await link.alarm();
    expect(reasons()).toEqual(["timeout"]);
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  test("a replaced socket that never answers isn't logged, while the live one keeps the alarm going", async () => {
    const old = socket(Date.now() - 120_000);
    old.serializeAttachment({ ...old.deserializeAttachment(), closedAt: Date.now() - 60_000 });
    const live = socket(Date.now());
    const link = await linkWith([old, live]);
    await link.alarm();
    await link.alarm();
    expect(reasons()).toEqual([]);
    expect(old.close).not.toHaveBeenCalled();
    expect(await link.status()).toMatchObject({ online: true });
  });

  test("the close that finally ends a socket the gateway closed isn't logged", async () => {
    const ws = socket(Date.now() - 120_000);
    const link = await linkWith([ws]);
    await link.alarm();
    await link.webSocketClose(ws as never, 1006, "");
    expect(reasons()).toEqual(["timeout"]);
  });

  test("the machine's own close is logged", async () => {
    const ws = socket(Date.now());
    const link = await linkWith([ws]);
    await link.webSocketClose(ws as never, 1000, "bye");
    expect(reasons()).toEqual(["closed"]);
  });

  test("a socket the gateway closed is offline and ignores what it still sends", async () => {
    const ws = socket(Date.now() - 60_000);
    ws.serializeAttachment({ ...ws.deserializeAttachment(), closedAt: Date.now() });
    const before = ws.deserializeAttachment();
    const link = await linkWith([ws]);
    expect(await link.status()).toMatchObject({ online: false });
    await link.webSocketMessage(
      ws as never,
      JSON.stringify({ v: 1, type: "status", state: "idle" }),
    );
    expect(ws.deserializeAttachment()).toEqual(before);
    expect(activity.record).not.toHaveBeenCalled();
  });
});

describe("MachineLink: pausing a machine", () => {
  const socket = () => {
    let session: object = { machineId: "m1", connectedAt: Date.now(), lastHeardAt: Date.now() };
    return {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      deserializeAttachment: () => structuredClone(session),
      serializeAttachment: (next: object) => {
        session = structuredClone(next);
      },
    };
  };
  const hello = JSON.stringify({
    v: 1,
    type: "hello",
    machineId: "m1",
    os: "macos",
    arch: "arm64",
    runnerVersion: "2.330.0",
  });

  test("a CLI that was offline for the resume hears of it on its next connect", async () => {
    const env = await createTestEnv();
    const db = createDb(env.DB);
    await db.insert(schema.machine).values({ id: "m1", name: "Mac", pausedAt: new Date() });
    const sockets: ReturnType<typeof socket>[] = [];
    const ctx = { ...memoryCtx().ctx, getWebSockets: () => sockets };
    const link = new MachineLink(ctx as never, env as never);
    const connect = async () => {
      const ws = socket();
      sockets.splice(0, 1, ws);
      await link.webSocketMessage(ws as never, hello);
      return ws.send.mock.calls.map(([frame]) => JSON.parse(frame as string));
    };
    expect(await connect()).toEqual([{ v: 1, type: "paused", paused: true, by: null }]);

    sockets.length = 0;
    await setMachinePaused(db, "m1", false, { userId: null, via: "cli" });
    await link.notifyPaused(false, null);

    expect(await connect()).toEqual([{ v: 1, type: "paused", paused: false, by: null }]);
    expect(await connect()).toEqual([]);
  });
});

describe("MachineLink: sending a job to the machine", () => {
  const socket = () => ({
    readyState: WebSocket.OPEN as number,
    send: vi.fn(),
    deserializeAttachment: () => ({
      machineId: "m1",
      connectedAt: Date.now(),
      lastHeardAt: Date.now(),
      hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0" },
    }),
  });
  const route = {
    id: "r1",
    machineId: "m1",
    machineName: "Mac",
    installationId: 7,
    repo: "leonel/cabal",
    repositoryId: 1,
    runId: 5,
    createdAt: Date.now(),
    state: "dispatched" as const,
    jobId: 42,
  };

  beforeEach(() => {
    minting.during.mockReset();
    github.deleteRunner.mockReset();
  });

  test("redelivery during registration and after reconnect mints just one live runner", async () => {
    const ws = socket();
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => [ws] };
    const link = new MachineLink(ctx as never, (await createTestEnv()) as never);
    const send = () => link.run({ route, workspaceId: "w1" });
    minting.during.mockImplementationOnce(async () => {
      expect(await send()).toBe("already_sent");
      ws.readyState = WebSocket.CLOSED;
    });
    expect(await send()).toBe("offline");
    expect(github.deleteRunner).toHaveBeenCalledOnce();
    ws.readyState = WebSocket.OPEN;
    expect(await send()).toBe("sent");
    expect(await send()).toBe("already_sent");
    expect(minting.during).toHaveBeenCalledTimes(2);
    expect(ws.send).toHaveBeenCalledOnce();
  });

  test("a machine that drops while its runner is minted is offline, and the next try sends", async () => {
    const ws = socket();
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => [ws] };
    const link = new MachineLink(ctx as never, (await createTestEnv()) as never);
    minting.during.mockImplementationOnce(() => {
      ws.readyState = WebSocket.CLOSED;
      ws.send.mockImplementation(() => {
        throw new TypeError("Can't call WebSocket send() after close().");
      });
    });

    expect(await link.run({ route, workspaceId: "w1" })).toBe("offline");
    expect(ws.send).not.toHaveBeenCalled();
    expect(state.data.has("sent:r1")).toBe(false);
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", expect.anything(), 99);

    // Back online: the job isn't taken for one already sent.
    ws.readyState = WebSocket.OPEN;
    ws.send.mockReset();
    expect(await link.run({ route, workspaceId: "w1" })).toBe("sent");
    expect(ws.send).toHaveBeenCalledTimes(1);
  });

  test("a send that throws is offline and leaves nothing behind", async () => {
    const ws = socket();
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => [ws] };
    const link = new MachineLink(ctx as never, (await createTestEnv()) as never);
    ws.send.mockImplementationOnce(() => {
      throw new TypeError("Can't call WebSocket send() after close().");
    });

    expect(await link.run({ route, workspaceId: "w1" })).toBe("offline");
    expect(state.data.has("sent:r1")).toBe(false);
    expect(github.deleteRunner).toHaveBeenCalledTimes(1);
  });
});

describe("MachineLink: jobs GitHub says are over", () => {
  // `heard` is false for a CLI that hasn't said hello on this socket yet.
  const socket = (hearsJobEnded?: boolean, heard = true) => {
    let session: unknown = {
      machineId: "m1",
      connectedAt: Date.now(),
      lastHeardAt: Date.now(),
      ...(heard
        ? { hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0", hearsJobEnded } }
        : {}),
    };
    return {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      deserializeAttachment: () => session,
      serializeAttachment: (next: unknown) => {
        session = next;
      },
    };
  };

  async function linkWith(ws?: ReturnType<typeof socket>) {
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => (ws ? [ws] : []) };
    state.data.set("sent:r1", sent({ checkAt: undefined }));
    return { state, link: new MachineLink(ctx as never, (await createTestEnv()) as never) };
  }

  const frames = (ws: ReturnType<typeof socket>) =>
    ws.send.mock.calls.map(([frame]) => JSON.parse(frame as string));
  const over = { v: 1, type: "job_ended", routeId: "r1" };
  const hello = {
    v: 1,
    type: "hello",
    machineId: "m1",
    os: "macos",
    arch: "arm64",
    runnerVersion: "2.330.0",
    hearsJobEnded: true,
  };

  test("the CLI hears its job is over", async () => {
    const ws = socket(true);
    const { link } = await linkWith(ws);
    await link.jobEnded("r1", { jobId: 42, runnerId: 99 });
    expect(frames(ws)).toEqual([over]);
  });

  test("another attempt on the route, another runner or an unknown route isn't ended", async () => {
    const ws = socket(true);
    const { state, link } = await linkWith(ws);
    await link.jobEnded("r1", { jobId: 41, runnerId: 99 });
    await link.jobEnded("r1", { jobId: 42, runnerId: 98 });
    await link.jobEnded("r2", { jobId: 42, runnerId: 99 });
    expect(ws.send).not.toHaveBeenCalled();
    expect(state.data.get("sent:r1")).not.toHaveProperty("ended");
  });

  test("a CLI that doesn't read job_ended isn't told", async () => {
    const ws = socket();
    const { link } = await linkWith(ws);
    await link.jobEnded("r1", { jobId: 42, runnerId: 99 });
    expect(ws.send).not.toHaveBeenCalled();
  });

  test("a CLI that was offline hears it after its hello", async () => {
    const { state } = await linkWith();
    const offline = new MachineLink(state.ctx as never, (await createTestEnv()) as never);
    await offline.jobEnded("r1", { jobId: 42, runnerId: 99 });
    state.data.set("sent:r2", sent({ jobId: 43, checkAt: undefined }));

    const ws = socket(true, false);
    const ctx = { ...state.ctx, getWebSockets: () => [ws] };
    const link = new MachineLink(ctx as never, (await createTestEnv()) as never);
    await link.webSocketMessage(ws as never, JSON.stringify(hello));
    expect(frames(ws)).toEqual([over]);
  });

  describe("when its job goes to another machine", () => {
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      github.jobStatus.mockReset().mockResolvedValue("queued");
      github.runnerOnline.mockReset().mockResolvedValue(false);
      github.runnerBusy.mockReset().mockResolvedValue(false);
      github.deleteRunner.mockReset().mockResolvedValue(undefined);
    });

    // A machine whose r1 runner never connected to GitHub, and what the CLI and Router are told.
    async function hung(ws?: ReturnType<typeof socket>, over: object = {}) {
      const state = memoryCtx();
      const told: string[] = [];
      ws?.send.mockImplementation((frame: string) => told.push(JSON.parse(frame).type));
      const router = {
        requeueSent: async () => void told.push("requeued"),
        release: async () => undefined,
      };
      const env = { ...(await createTestEnv()), ROUTER: { getByName: () => router } };
      const sockets = ws ? [ws] : [];
      const ctx = { ...state.ctx, getWebSockets: () => sockets };
      state.data.set("sent:r1", sent(over));
      return { state, told, sockets, link: new MachineLink(ctx as never, env as never) };
    }
    const failed = { v: 1, type: "job", routeId: "r1", state: "failed" };

    test("the CLI is told to stop the runner before the job goes back in line", async () => {
      const ws = socket(true);
      const { link, told } = await hung(ws);
      await link.alarm();
      expect(told).toEqual(["job_ended", "requeued"]);
      expect(frames(ws)).toEqual([over]);
    });

    test("a CLI that was offline hears it after its hello, until it says the runner is over", async () => {
      const { link, sockets, state } = await hung();
      await link.alarm();
      const ws = socket(true, false);
      sockets.push(ws);
      await link.webSocketMessage(ws as never, JSON.stringify(hello));
      expect(frames(ws)).toEqual([over]);

      await link.webSocketMessage(ws as never, JSON.stringify(failed));
      expect([...state.data.keys()]).toEqual([]);
    });

    test("the job can't come back here until the runner is over", async () => {
      const ws = socket(true);
      const { link, state } = await hung(ws);
      const want = { routeId: "r1", workspaceId: "w1" };
      await link.alarm();
      expect(await link.reserve(want)).toBe(false);
      expect(await link.reserve({ ...want, routeId: "r2" })).toBe(true);
      state.data.delete("hold:r2");
      await link.webSocketMessage(ws as never, JSON.stringify(failed));
      expect(await link.reserve(want)).toBe(true);
    });

    test("a CLI that never answers gets the job again after a while", async () => {
      const { link, state } = await hung(socket(true));
      await link.alarm();
      const toldAt = Date.now() - STOP_WAIT_MS;
      state.data.set("gone:r1", { at: toldAt, toldAt });
      expect(await link.reserve({ routeId: "r1", workspaceId: "w1" })).toBe(true);
    });

    test("a re-run sent on the route during the check keeps its runner", async () => {
      github.jobRunner.mockReset().mockResolvedValue({ status: "completed", runnerId: null });
      const ws = socket(true);
      const { link, state } = await hung(ws, { checkAt: undefined, claimAt: Date.now() - 1 });
      const rerun = sent({ jobId: 43, runner: { ...runner, id: 100 }, checkAt: undefined });
      github.deleteRunner.mockImplementation(async () => void state.data.set("sent:r1", rerun));
      await link.alarm();
      expect(ws.send).not.toHaveBeenCalled();
      expect(state.data.get("sent:r1")).toEqual(rerun);
    });

    test("a CLI that doesn't read job_ended isn't told", async () => {
      const ws = socket();
      const { link, told } = await hung(ws);
      await link.alarm();
      expect(told).toEqual(["requeued"]);
      // It never stops the runner, so the job doesn't wait for that.
      expect(await link.reserve({ routeId: "r1", workspaceId: "w1" })).toBe(true);
    });

    test("the CLI saying it started confirms a send whose confirmation was lost", async () => {
      const ws = socket(true);
      const checkAt = Date.now() + 30_000;
      const { link, state } = await hung(ws, { checkAt, claimAt: checkAt + 60_000 });
      const started = { ...failed, state: "started" };
      await link.webSocketMessage(ws as never, JSON.stringify(started));
      expect(state.data.get("sent:r1")).toMatchObject({
        checkAt: undefined,
        claimAt: expect.any(Number),
      });
    });

    test("a runner that never connects gives up its job and is stopped, with the machine online", async () => {
      github.jobRunner.mockReset().mockResolvedValue({ status: "queued", runnerId: null });
      const ws = socket(true);
      const due = { checkAt: undefined, claimAt: Date.now() - 1 };
      const { link, told, state } = await hung(ws, { ...due, sentAt: Date.now() - 60_000 });
      await link.alarm();
      expect(told).toEqual([]);

      const overdue = { ...due, sentAt: Date.now() - CONNECT_WITHIN_MS };
      github.runnerOnline.mockResolvedValue(true);
      state.data.set("sent:r1", sent(overdue));
      await link.alarm();
      expect(told).toEqual([]);
      expect(state.data.get("sent:r1")).toHaveProperty("claimAt");

      github.runnerOnline.mockResolvedValue(false);
      state.data.set("sent:r1", sent(overdue));
      await link.alarm();
      expect(told).toEqual(["job_ended", "requeued"]);
      expect(state.data.has("sent:r1")).toBe(false);
    });

    test("a runner removed because another took its job is stopped too", async () => {
      github.jobRunner.mockReset().mockResolvedValue({
        status: "in_progress",
        runnerId: 7,
        runnerName: "other",
      });
      const ws = socket(true);
      const { link } = await hung(ws, { checkAt: undefined, claimAt: Date.now() - 1 });
      await link.alarm();
      expect(github.deleteRunner).toHaveBeenCalledTimes(1);
      expect(frames(ws)).toEqual([over]);
    });
  });
});
