import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { startAnswer } from "@relayrunner/provider-adapter/provider-api";
import { createTestEnv } from "../testing.ts";
import {
  apiProviderPick,
  type ApiPickDeps,
  ProviderBackoff,
  rateLimitWait,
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

describe("apiProviderPick", () => {
  let env: Env;
  let db: Db;
  let deps: ApiPickDeps & { route: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    env = await createTestEnv();
    db = createDb(env.DB);
    deps = {
      account: async () => account,
      route: vi.fn(async () => ({ ok: true as const })),
      backoff: new ProviderBackoff(),
    } as never;
  });

  test("answers the label once its ProviderRunner keeps the route, without asking the provider", async () => {
    const pick = await apiProviderPick(env, db, "mock", job, 2, deps);

    expect(pick).toMatch(/^relayrunner-mock-2cpu-[0-9a-f]{12}$/);
    expect(deps.route).toHaveBeenCalledWith(
      expect.objectContaining({ label: pick, provider: "mock", cpus: 2, runId: 100 }),
    );
  });

  test("a route that can't be kept skips the step", async () => {
    deps.route.mockResolvedValue({ ok: false, refused: { outcome: "balance_low" } });
    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "balance_low" },
    });
    deps.route.mockRejectedValue(new Error("object reset"));
    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "failed", code: "route_failed" },
    });
  });

  test("skips the step without routing when the balance can't cover the hold", async () => {
    deps.fits = vi.fn(async () => false);

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "balance_low" },
    });
    expect(deps.fits).toHaveBeenCalledWith("mock", job.workspaceId);
    expect(deps.route).not.toHaveBeenCalled();
  });

  test("never routes to a provider RelayRunner has no key for", async () => {
    deps.account = async () => null;

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toBeNull();
    expect(deps.route).not.toHaveBeenCalled();
  });

  test("skips a provider that's backing off, without routing", async () => {
    for (let i = 0; i < 3; i++) deps.backoff.record("mock", { outcome: "no_answer" });

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "failed", code: "backing_off" },
    });
    expect(deps.route).not.toHaveBeenCalled();
  });

  test("passes a provider whose start limit is full to the next step, until its wait is up", async () => {
    let now = 0;
    deps.now = () => now;
    deps.backoff.record("mock", { outcome: "full", code: "rate_limited" }, 0, 60);

    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toEqual({
      refused: { outcome: "full", code: "rate_limited" },
    });
    expect(deps.route).not.toHaveBeenCalled();
    now = 60_000;
    expect(await apiProviderPick(env, db, "mock", job, 2, deps)).toMatch(/^relayrunner-mock-/);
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

  test("a start-limit refusal skips the provider for its wait, and a taken start clears it", () => {
    const backoff = new ProviderBackoff();
    backoff.record("mock", { outcome: "full", code: "rate_limited" }, 0, 90);
    expect(backoff.limited("mock", 89_999)).toBe(true);
    expect(backoff.limited("mock", 90_000)).toBe(false);
    expect(backoff.blocked("mock", 0)).toBe(false);
    backoff.record("mock", { outcome: "full", code: "rate_limited" }, 0, 90);
    backoff.record("mock", null, 1);
    expect(backoff.limited("mock", 1)).toBe(false);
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

describe("rateLimitWait", () => {
  const refusedWith = (status: number, body: unknown) => {
    const result = startAnswer(status, body);
    if (result.ok) throw new Error("accepted");
    return result;
  };

  test("is the wait a start-limit refusal asks for, up to an hour", () => {
    const limited = (seconds?: number) =>
      refusedWith(429, {
        error: { code: "rate_limited", outcome: "failed", retry_after_seconds: seconds },
      });
    expect(rateLimitWait(limited(30))).toBe(30);
    expect(rateLimitWait(limited(5 * 3600))).toBe(3600);
    expect(rateLimitWait(limited())).toBe(60);
  });

  test("is null for any other refusal", () => {
    expect(
      rateLimitWait(refusedWith(503, { error: { code: "unavailable", outcome: "failed" } })),
    ).toBeNull();
    expect(rateLimitWait({ ok: false, refusal: null, message: "" })).toBeNull();
  });
});

describe("startRefusal", () => {
  test.each([
    [null, null, { outcome: "no_answer" }],
    [
      503,
      { error: { code: "unavailable", outcome: "failed" } },
      { outcome: "full", code: "unavailable" },
    ],
    [429, null, { outcome: "full", code: "rate_limited" }],
    [
      422,
      { error: { code: "unsupported", outcome: "failed", detail_code: "size_unavailable" } },
      { outcome: "cannot_serve", code: "size_unavailable" },
    ],
    [
      402,
      { error: { code: "quota_exceeded", outcome: "failed" } },
      { outcome: "payment_required", code: "quota_exceeded" },
    ],
    [401, null, { outcome: "unauthorized", code: "unauthenticated" }],
    [500, null, { outcome: "failed", code: "provider_error" }],
    [
      504,
      { error: { code: "timeout", outcome: "unknown" } },
      { outcome: "failed", code: "timeout" },
    ],
    [201, {}, { outcome: "failed", code: "rate_not_accepted" }],
  ])("%s", (status, body, refusal) => {
    const result =
      status === null
        ? { ok: false as const, refusal: null, message: "" }
        : startAnswer(status, body);
    if (result.ok) throw new Error("accepted");
    expect(startRefusal(result)).toEqual(refusal);
  });
});
