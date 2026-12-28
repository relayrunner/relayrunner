import type { AdapterAccount, AdapterContext, Lease } from "@relayrunner/provider-adapter";
import { describe, expect, it, vi } from "vitest";
import groundbox, {
  type CiRunner,
  GROUNDBOX_API,
  groundboxError,
  leaseStatus,
  platformOf,
  runnerBody,
  runnerUsage,
} from "./adapter.ts";

const account: AdapterAccount = { key: "gbx_test", customer: "cus-abc" };

const lease: Lease = {
  leaseId: "lse-01jfy3c6m4a2b3c4d5e6f7g8h9",
  customer: "cus-abc",
  shape: { os: "linux", arch: "x64", cpus: 3, memoryGib: 8 },
  github: { repository: "acme/api", jitConfig: "jit-secret" },
  expiresAt: "2026-12-19T00:05:00.000Z",
  maxRuntimeSeconds: 3600,
};

const runner = (over: Partial<CiRunner> = {}): CiRunner => ({
  id: "3f1c2b9e",
  status: "queued",
  held_reason: null,
  created_at: "2026-12-19T00:00:00.000Z",
  started_at: null,
  finished_at: null,
  end_reason: null,
  ...over,
});

type Call = { url: string; init: RequestInit };

function fake(...answers: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (!next) throw new Error("no more answers");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  const ctx: AdapterContext = { fetch: fetcher, now: () => Date.parse("2026-12-19T00:01:00Z") };
  return { calls, ctx };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const list = (...runners: CiRunner[]) => json(200, { data: runners, next_cursor: null });

describe("runnerBody", () => {
  it("runs GitHub's runner with the JIT config in env, never in the command", () => {
    const body = runnerBody(lease);
    expect(body).toEqual({
      platform: "linux",
      vcpus: 4,
      command: 'cd ~/actions-runner && ./run.sh --jitconfig "$JIT_CONFIG"',
      env: { JIT_CONFIG: "jit-secret" },
      labels: { customer: "cus-abc", lease: lease.leaseId },
      max_seconds: 3600,
    });
    expect(body?.command).not.toContain("jit-secret");
  });

  it("uses PowerShell on Windows and clamps max_seconds to Groundbox's range", () => {
    const body = runnerBody({
      ...lease,
      shape: { ...lease.shape, os: "windows" },
      maxRuntimeSeconds: 99_999,
    });
    expect(body?.command).toBe("cd C:\\actions-runner; .\\run.cmd --jitconfig $env:JIT_CONFIG");
    expect(body?.max_seconds).toBe(21_600);
    expect(runnerBody({ ...lease, maxRuntimeSeconds: 5 })?.max_seconds).toBe(60);
  });

  it("is null for a machine Groundbox doesn't have", () => {
    expect(runnerBody({ ...lease, shape: { ...lease.shape, cpus: 64 } })).toBeNull();
    expect(runnerBody({ ...lease, shape: { ...lease.shape, os: "freebsd" } })).toBeNull();
  });
});

describe("platformOf", () => {
  it("maps os and arch onto Groundbox's platforms", () => {
    expect(platformOf({ os: "linux", arch: "x64" })).toBe("linux");
    expect(platformOf({ os: "linux", arch: "arm64" })).toBe("arm64");
    expect(platformOf({ os: "macos", arch: "arm64" })).toBe("macos");
    expect(platformOf({ os: "macos", arch: "x64" })).toBeNull();
    expect(platformOf({ os: "windows", arch: "arm64" })).toBeNull();
  });
});

describe("start", () => {
  it("posts the runner with the lease id as the Idempotency-Key", async () => {
    const { calls, ctx } = fake(json(200, runner()));
    expect(await groundbox.start(ctx, account, lease)).toEqual({
      ok: true,
      providerRef: "3f1c2b9e",
      acceptedAt: "2026-12-19T00:00:00.000Z",
    });
    expect(calls[0].url).toBe(`${GROUNDBOX_API}/ci/runners`);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer gbx_test");
    expect(headers["idempotency-key"]).toBe(lease.leaseId);
  });

  it("accepts a runner queued for capacity", async () => {
    const { ctx } = fake(json(200, runner({ held_reason: "no_capacity" })));
    expect((await groundbox.start(ctx, account, lease)).ok).toBe(true);
  });

  it("refuses and cancels a runner held for the team's money", async () => {
    const { calls, ctx } = fake(json(200, runner({ held_reason: "out_of_credit" })), json(200, {}));
    expect(await groundbox.start(ctx, account, lease)).toMatchObject({
      ok: false,
      refusal: { code: "quota_exceeded", detailCode: "out_of_credit", outcome: "failed" },
    });
    expect(calls[1].url).toBe(`${GROUNDBOX_API}/ci/runners/3f1c2b9e/cancel`);
  });

  it("refuses a shape without calling Groundbox", async () => {
    const { calls, ctx } = fake();
    const result = await groundbox.start(ctx, account, {
      ...lease,
      shape: { ...lease.shape, cpus: 64 },
    });
    expect(result).toMatchObject({ ok: false, refusal: { code: "unsupported" } });
    expect(calls).toHaveLength(0);
  });

  it("retries once with the same body after the connection drops", async () => {
    const { calls, ctx } = fake(new Error("reset"), json(200, runner()));
    expect((await groundbox.start(ctx, account, lease)).ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].init.body).toBe(calls[0].init.body);
  });

  it("leaves time for the retry when the first try times out", async () => {
    let clock = 0;
    const timeouts: number[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      return new Promise<Response>((resolve, reject) => {
        const started = Date.now();
        signal.addEventListener("abort", () => {
          timeouts.push(Date.now() - started);
          clock += Date.now() - started;
          reject(signal.reason);
        });
        if (timeouts.length === 1) resolve(json(200, runner()));
      });
    }) as unknown as typeof fetch;
    vi.useFakeTimers();
    try {
      const pending = groundbox.start({ fetch: fetcher, now: () => clock }, account, lease);
      await vi.advanceTimersByTimeAsync(6_000);
      expect((await pending).ok).toBe(true);
      expect(timeouts).toEqual([6_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers with no refusal when Groundbox never answered", async () => {
    const { ctx } = fake(new Error("reset"), new Error("reset"));
    expect(await groundbox.start(ctx, account, lease)).toMatchObject({ ok: false, refusal: null });
  });

  it("maps Groundbox's errors", async () => {
    const { ctx } = fake(
      json(402, { error: { code: "paid_plan_required", message: "", request_id: "req_1" } }),
    );
    expect(await groundbox.start(ctx, account, lease)).toMatchObject({
      ok: false,
      refusal: { code: "quota_exceeded", detailCode: "paid_plan_required", outcome: "failed" },
    });
  });
});

describe("groundboxError", () => {
  const err = (code: string, details?: unknown) => ({ error: { code, message: "", details } });
  it("names the reason a 403 gives and reads Retry-After", () => {
    expect(groundboxError(403, err("forbidden", { reason: "ci_runners_not_open" }), null)).toEqual({
      code: "forbidden",
      detailCode: "ci_runners_not_open",
      outcome: "failed",
      retryAfterSeconds: null,
    });
    expect(groundboxError(429, err("rate_limited"), "7")).toMatchObject({
      code: "rate_limited",
      retryAfterSeconds: 7,
    });
  });
  it("leaves a still-running idempotent request and 5xx answers unknown", () => {
    expect(groundboxError(409, err("conflict"), null).outcome).toBe("unknown");
    expect(groundboxError(409, err("idempotency_key_reused"), null).outcome).toBe("failed");
    expect(groundboxError(500, err("internal"), null)).toMatchObject({
      code: "provider_error",
      outcome: "unknown",
    });
  });
});

describe("status", () => {
  it("finds the runner by its lease label", async () => {
    const { calls, ctx } = fake(list(runner({ status: "running" })));
    expect(await groundbox.status(ctx, account, lease.leaseId)).toBe("running");
    expect(calls[0].url).toBe(
      `${GROUNDBOX_API}/ci/runners?labels%5Blease%5D=${lease.leaseId}&limit=1`,
    );
  });

  it("is unknown when Groundbox has no runner for the lease", async () => {
    const { ctx } = fake(list());
    expect(await groundbox.status(ctx, account, lease.leaseId)).toBe("unknown");
  });

  it("throws when Groundbox can't say", async () => {
    const { ctx } = fake(json(500, {}));
    await expect(groundbox.status(ctx, account, lease.leaseId)).rejects.toThrow();
  });
});

describe("leaseStatus", () => {
  it("tells a job that failed from a machine that did", () => {
    expect(leaseStatus(runner({ status: "starting" }))).toBe("starting");
    expect(leaseStatus(runner({ status: "completed" }))).toBe("ended");
    expect(leaseStatus(runner({ status: "timed_out" }))).toBe("ended");
    expect(leaseStatus(runner({ status: "canceled" }))).toBe("cancelled");
    expect(leaseStatus(runner({ status: "failed", end_reason: "exited" }))).toBe("ended");
    expect(leaseStatus(runner({ status: "failed", end_reason: "worker_lost" }))).toBe("failed");
  });
});

describe("cancel", () => {
  it("cancels the lease's runner", async () => {
    const { calls, ctx } = fake(list(runner({ status: "running" })), json(200, runner()));
    expect(await groundbox.cancel(ctx, account, lease.leaseId, "not_needed")).toBe("cancelled");
    expect(calls[1].init.method).toBe("POST");
  });

  it("is unknown when there's no runner yet, and false when the lookup fails", async () => {
    expect(await groundbox.cancel(fake(list()).ctx, account, lease.leaseId, "not_needed")).toBe(
      "unknown",
    );
    expect(
      await groundbox.cancel(fake(json(503, {})).ctx, account, lease.leaseId, "not_needed"),
    ).toBe(false);
  });
});

describe("usage", () => {
  const now = Date.parse("2026-12-19T00:05:00Z");

  it("counts machine seconds from the command's start to its end, final once ended", () => {
    expect(
      runnerUsage(
        runner({
          status: "completed",
          started_at: "2026-12-19T00:00:04.000Z",
          finished_at: "2026-12-19T00:05:04.500Z",
        }),
        now,
      ),
    ).toEqual({
      status: "final",
      as_of: "2026-12-19T00:05:00.000Z",
      lines: [
        {
          item: "machine",
          quantity: "301",
          unit: "machine_second",
          start: "2026-12-19T00:00:04.000Z",
          end: "2026-12-19T00:05:04.500Z",
        },
      ],
    });
  });

  it("accrues to now while it runs, and owes nothing for a runner that never started", () => {
    const running = runnerUsage(
      runner({ status: "running", started_at: "2026-12-19T00:04:00.000Z" }),
      now,
    );
    expect(running.status).toBe("accruing");
    expect(running.lines[0].quantity).toBe("60");
    expect(runnerUsage(runner({ status: "canceled" }), now)).toMatchObject({
      status: "final",
      lines: [],
    });
  });

  it("owes nothing for a machine Groundbox lost mid-job", () => {
    expect(
      runnerUsage(
        runner({
          status: "failed",
          end_reason: "worker_lost",
          started_at: "2026-12-19T00:00:04.000Z",
          finished_at: "2026-12-19T00:03:04.000Z",
        }),
        now,
      ),
    ).toMatchObject({ status: "final", lines: [] });
  });

  it("is null when Groundbox has no runner for the lease", async () => {
    expect(await groundbox.usage(fake(list()).ctx, account, lease.leaseId)).toBeNull();
  });
});
