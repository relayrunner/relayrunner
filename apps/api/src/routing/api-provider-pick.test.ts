import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import {
  apiProviderPick,
  type ApiPickDeps,
  ProviderBackoff,
  startRefusal,
} from "./api-provider-pick.ts";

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
      mint: vi.fn(async () => ({
        scope,
        jit: { runnerId: 5, encodedJitConfig: "jit" },
      })),
      start: vi.fn(),
      removeRunner: vi.fn(async () => undefined),
      backoff: new ProviderBackoff(),
    } as never;
  });

  test("answers the label once the label's runner object says the provider accepted", async () => {
    deps.start.mockResolvedValue({ ok: true, rate: "mock-2vcpu-linux" });

    const pick = await apiProviderPick(env, db, "mock", job, 2, deps);

    expect(pick).toMatch(/^relayrunner-mock-2cpu-[0-9a-f]{12}$/);
    expect(deps.mint.mock.calls[0]![2]).toEqual({ name: pick, labels: [pick] });
    expect(deps.start).toHaveBeenCalledWith(
      expect.objectContaining({
        label: pick,
        provider: "mock",
        cpus: 2,
        runId: 100,
      }),
      { runnerId: 5, scope, jitConfig: "jit" },
    );
    expect(deps.removeRunner).not.toHaveBeenCalled();
  });

  test("skips the step when the provider refuses, and drops the runner", async () => {
    deps.start.mockResolvedValue({
      ok: false,
      refused: { outcome: "full", code: "at_capacity" },
    });

    const pick = await apiProviderPick(env, db, "mock", job, 2, deps);

    expect(pick).toEqual({ refused: { outcome: "full", code: "at_capacity" } });
    expect(deps.removeRunner).toHaveBeenCalledWith("ghs_test", scope, 5);
  });

  test("skips the step when the runner object can't be reached", async () => {
    deps.start.mockRejectedValue(new Error("object reset"));

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "failed", code: "start_failed" },
    });
    expect(deps.removeRunner).toHaveBeenCalled();
  });

  test("skips the step without minting a runner when the balance can't cover the hold", async () => {
    deps.fits = vi.fn(async () => false);

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "balance_low" },
    });
    expect(deps.fits).toHaveBeenCalledWith("mock", job.workspaceId);
    expect(deps.mint).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
  });

  test("a queue-time route answers the label without minting a runner or asking the provider", async () => {
    deps.route = vi.fn(async () => ({ ok: true as const }));

    const pick = await apiProviderPick(env, db, "mock", job, 2, deps);

    expect(pick).toMatch(/^relayrunner-mock-2cpu-[0-9a-f]{12}$/);
    expect(deps.route).toHaveBeenCalledWith(expect.objectContaining({ label: pick, cpus: 2 }));
    expect(deps.mint).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
  });

  test("a queue-time route that can't be kept skips the step", async () => {
    deps.route = vi.fn(async () => ({
      ok: false as const,
      refused: { outcome: "balance_low" as const },
    }));
    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "balance_low" },
    });
    deps.route = vi.fn(async () => {
      throw new Error("object reset");
    });
    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "failed", code: "route_failed" },
    });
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

  test("stops asking a provider that keeps not answering, without minting", async () => {
    deps.start.mockResolvedValue({
      ok: false,
      refused: { outcome: "no_answer" },
    });
    for (let i = 0; i < 3; i++) await apiProviderPick(env, db, "mock", job, 2, deps);

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "failed", code: "backing_off" },
    });
    expect(deps.mint).toHaveBeenCalledTimes(3);
  });
});

describe("ProviderBackoff", () => {
  const noAnswer = { outcome: "no_answer" as const };

  test("rests a provider after three failures in a row, doubling up to ten minutes", () => {
    const backoff = new ProviderBackoff();
    backoff.record("mock", noAnswer, 0);
    backoff.record("mock", noAnswer, 0);
    expect(backoff.blocked("mock", 0)).toBe(false);
    backoff.record("mock", noAnswer, 0);
    expect(backoff.blocked("mock", 59_999)).toBe(true);
    expect(backoff.blocked("mock", 60_000)).toBe(false);
    backoff.record("mock", noAnswer, 60_000);
    expect(backoff.blocked("mock", 60_000 + 119_999)).toBe(true);
    for (let i = 0; i < 10; i++) backoff.record("mock", noAnswer, 0);
    expect(backoff.blocked("mock", 600_000)).toBe(false);
  });

  test("a refusal that isn't a failure, or a success, clears it", () => {
    const backoff = new ProviderBackoff();
    for (let i = 0; i < 3; i++) backoff.record("mock", noAnswer, 0);
    backoff.record("mock", null, 1);
    expect(backoff.blocked("mock", 1)).toBe(false);
    for (let i = 0; i < 3; i++) backoff.record("mock", { outcome: "full" }, 0);
    expect(backoff.blocked("mock", 0)).toBe(false);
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
