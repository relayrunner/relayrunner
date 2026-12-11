import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { readRequest } from "../sandboxes/provider-api-store.ts";
import { apiProviderPick, type ApiPickDeps, startRefusal } from "./api-provider-pick.ts";

const job = {
  workspaceId: "w1",
  installationId: 7,
  repositoryId: 9,
  repo: "acme/app",
  runId: 100,
  runAttempt: 1,
};
const account = {
  provider: "mock" as const,
  baseUrl: "https://mock.example.com",
  key: "k",
  customer: "cus_1",
};
const scope = { kind: "repo" as const, repo: "acme/app" };

describe("apiProviderPick", () => {
  let env: Env;
  let db: Db;
  let deps: ApiPickDeps & {
    track: ReturnType<typeof vi.fn>;
    cancelUnanswered: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    removeRunner: ReturnType<typeof vi.fn>;
    mint: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    env = await createTestEnv();
    db = createDb(env.DB);
    deps = {
      token: async () => "ghs_test",
      account: async () => account,
      mint: vi.fn(async () => ({ scope, jit: { runnerId: 5, encodedJitConfig: "jit" } })),
      start: vi.fn(),
      removeRunner: vi.fn(async () => undefined),
      track: vi.fn(async () => undefined),
      cancelUnanswered: vi.fn(async () => undefined),
    } as never;
  });

  const requestOf = () => deps.start.mock.calls[0]![2].requestId as string;

  test("answers the label once the provider accepts, and has its runner watched", async () => {
    deps.start.mockResolvedValue({
      answer: { status: 202, body: { rate: "mock-2vcpu-linux" } },
      outcome: { ok: true, rate: "mock-2vcpu-linux", runnerId: null },
    });

    const pick = await apiProviderPick(env, db, "mock", job, 2, deps);

    expect(pick).toMatch(/^relayrunner-mock-2cpu-[0-9a-f]{12}$/);
    expect(deps.mint.mock.calls[0]![2]).toEqual({ name: pick, labels: [pick] });
    expect(deps.track).toHaveBeenCalledWith(
      expect.objectContaining({ label: pick, runnerId: 5, rate: "mock-2vcpu-linux", scope }),
    );
    expect(await readRequest(db, requestOf())).toMatchObject({
      state: "accepted",
      rate: "mock-2vcpu-linux",
      label: pick,
      githubRunnerId: 5,
      cpus: 2,
      customer: "cus_1",
    });
    expect(deps.removeRunner).not.toHaveBeenCalled();
  });

  test("skips the step when the provider is full, and drops the runner", async () => {
    deps.start.mockResolvedValue({
      answer: { status: 429, body: { error: { code: "at_capacity" } } },
      outcome: { ok: false, reason: "full", message: "full" },
    });

    const pick = await apiProviderPick(env, db, "mock", job, 2, deps);

    expect(pick).toEqual({ refused: { outcome: "full", code: "at_capacity" } });
    expect(deps.removeRunner).toHaveBeenCalledWith("ghs_test", scope, 5);
    expect(deps.track).not.toHaveBeenCalled();
    expect(deps.cancelUnanswered).not.toHaveBeenCalled();
    expect(await readRequest(db, requestOf())).toMatchObject({
      state: "refused",
      refusal: "full:at_capacity",
    });
  });

  test("cancels a runner the provider never answered for", async () => {
    deps.start.mockResolvedValue({
      answer: null,
      outcome: { ok: false, reason: "error", message: "no answer" },
    });

    const pick = await apiProviderPick(env, db, "mock", job, 2, deps);

    expect(pick).toEqual({ refused: { outcome: "no_answer" } });
    expect(deps.cancelUnanswered).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "mock", requestId: requestOf() }),
    );
  });

  test("never asks a provider RelayRunner has no key for", async () => {
    deps.account = async () => null;

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toBeNull();
    expect(deps.mint).not.toHaveBeenCalled();
  });

  test("skips the step without asking when GitHub won't mint a runner", async () => {
    deps.mint.mockRejectedValue(new Error("403"));

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "failed", code: "runner_unavailable" },
    });
    expect(deps.start).not.toHaveBeenCalled();
  });
});

describe("startRefusal", () => {
  test.each([
    [null, null, { outcome: "no_answer" }],
    [503, null, { outcome: "full" }],
    [
      422,
      { error: { code: "size_unavailable" } },
      { outcome: "cannot_serve", code: "size_unavailable" },
    ],
    [402, null, { outcome: "payment_required" }],
    [401, null, { outcome: "unauthorized" }],
    [500, null, { outcome: "failed", code: "500" }],
    [202, {}, { outcome: "failed" }],
  ])("%s", (status, body, refusal) => {
    expect(startRefusal(status, body)).toEqual(refusal);
  });
});
