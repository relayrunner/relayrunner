import type { AdapterAccount, AdapterContext, Lease } from "@relayrunner/provider-adapter";
import { describe, expect, it } from "vitest";
import boat, {
  BOAT_API,
  boatError,
  leaseStatus,
  type Sandbox,
  sandboxBody,
  sandboxUsage,
  type SandboxUsage,
  sizeFor,
} from "./adapter.ts";

const account: AdapterAccount = { key: "boat_test", customer: "cus-abc" };

const lease: Lease = {
  leaseId: "lse-01jfy3c6m4a2b3c4d5e6f7g8h9",
  customer: "cus-abc",
  shape: { os: "linux", arch: "x64", cpus: 3, memoryGib: 8 },
  github: { repository: "acme/api", jitConfig: "jit-secret" },
  expiresAt: "2026-12-19T00:05:00.000Z",
  maxRuntimeSeconds: 3600,
};

const sandbox = (over: Partial<Sandbox> = {}): Sandbox => ({
  id: "bx_23456789",
  state: "provisioning",
  setupStatus: "pending",
  createdAt: "2026-12-19T00:00:00.000Z",
  ...over,
});

const meter = (over: Partial<SandboxUsage> = {}): SandboxUsage => ({
  sandboxType: "default",
  seconds: 300,
  billingMultiplier: 1,
  since: "2026-12-19T00:00:00.000Z",
  until: "2026-12-19T00:05:00.000Z",
  running: false,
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
  const ctx: AdapterContext = {
    fetch: fetcher,
    now: () => Date.parse("2026-12-19T00:05:00Z"),
  };
  return { calls, ctx };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const list = (...sandboxes: Sandbox[]) => json(200, { ok: true, sandboxes });

describe("sandboxBody", () => {
  it("asks for a CI sandbox that holds none of the account's secrets", () => {
    const body = sandboxBody(lease);
    expect(body).toMatchObject({
      ci: true,
      type: "default",
      name: lease.leaseId,
      labels: { customer: "cus-abc", lease: lease.leaseId },
      env: { JIT_CONFIG: "jit-secret" },
      environment: "relayrunner-ci",
      monitoring: false,
      failFast: true,
      ttlSeconds: 3600,
    });
    // The JIT config is read from env on the machine, never written into the script.
    expect(body?.setupScript).toContain('--jitconfig "$JIT_CONFIG"');
    expect(body?.setupScript).not.toContain("jit-secret");
    expect(body).not.toHaveProperty("noEnv");
  });

  it("stops its own sandbox once the runner exits", () => {
    const script = sandboxBody(lease)?.setupScript ?? "";
    expect(script.indexOf('stop "$BOAT_ID"')).toBeGreaterThan(script.indexOf("./run.sh"));
  });

  it("caps the lifetime at a CI sandbox's 6 hours", () => {
    expect(sandboxBody({ ...lease, maxRuntimeSeconds: 99_999 })?.ttlSeconds).toBe(21_600);
  });

  it("is null for a machine Boat doesn't have", () => {
    expect(sandboxBody({ ...lease, shape: { ...lease.shape, cpus: 32 } })).toBeNull();
    expect(sandboxBody({ ...lease, shape: { ...lease.shape, arch: "arm64" } })).toBeNull();
    expect(sandboxBody({ ...lease, shape: { ...lease.shape, os: "macos" } })).toBeNull();
  });
});

describe("sizeFor", () => {
  it("picks the smallest size with enough vCPUs", () => {
    const shape = (cpus: number) => ({
      os: "linux",
      arch: "x64",
      cpus,
      memoryGib: 0,
    });
    expect(sizeFor(shape(2))).toBe("small");
    expect(sizeFor(shape(4))).toBe("default");
    expect(sizeFor(shape(5))).toBe("large");
    expect(sizeFor(shape(16))).toBe("xlarge");
  });
});

describe("start", () => {
  it("creates the sandbox with the lease id as the Idempotency-Key", async () => {
    const { calls, ctx } = fake(json(202, { ok: true, sandbox: sandbox() }));
    expect(await boat.start(ctx, account, lease)).toEqual({
      ok: true,
      providerRef: "bx_23456789",
      acceptedAt: "2026-12-19T00:00:00.000Z",
    });
    expect(calls[0].url).toBe(`${BOAT_API}/sandboxes`);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer boat_test");
    expect(headers["idempotency-key"]).toBe(lease.leaseId);
  });

  it("starts with noEnv on an account without the environment", async () => {
    const { calls, ctx } = fake(
      json(400, {
        ok: false,
        code: "unknown_environment",
        error: { code: "unknown_environment" },
      }),
      json(202, { ok: true, sandbox: sandbox() }),
    );
    expect(await boat.start(ctx, account, lease)).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
    const retry = JSON.parse(String(calls[1].init.body));
    expect(retry.noEnv).toBe(true);
    expect(retry).not.toHaveProperty("environment");
    const headers = calls[1].init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe(`${lease.leaseId}-noenv`);
  });

  it("refuses a shape without calling Boat", async () => {
    const { calls, ctx } = fake();
    const result = await boat.start(ctx, account, {
      ...lease,
      shape: { ...lease.shape, arch: "arm64" },
    });
    expect(result).toMatchObject({
      ok: false,
      refusal: { code: "unsupported" },
    });
    expect(calls).toHaveLength(0);
  });

  it("passes on a full start window so the Router moves on", async () => {
    const { ctx } = fake(
      json(429, {
        error: "rate_limited",
        window: "minute",
        retryAfterSeconds: 12,
      }),
    );
    expect(await boat.start(ctx, account, lease)).toMatchObject({
      ok: false,
      refusal: {
        code: "rate_limited",
        detailCode: "rate_limited",
        retryAfterSeconds: 12,
      },
    });
  });

  it("answers with no refusal when Boat never answered", async () => {
    const { ctx } = fake(new Error("reset"));
    expect(await boat.start(ctx, account, lease)).toMatchObject({
      ok: false,
      refusal: null,
    });
  });
});

describe("boatError", () => {
  it("reads the account's limits as quota, however Boat sends the code", () => {
    expect(boatError(403, { error: "machine_class_plan_required" }, null)).toMatchObject({
      code: "quota_exceeded",
      detailCode: "machine_class_plan_required",
      outcome: "failed",
    });
    expect(boatError(402, { error: "billing_required" }, null).code).toBe("quota_exceeded");
    expect(boatError(429, { code: "IP_RATE_LIMIT_EXCEEDED", retryAfter: 4 }, null)).toMatchObject({
      code: "rate_limited",
      retryAfterSeconds: 4,
    });
  });

  it("reads a full start window or concurrency cap as rate limited, with Boat's wait", () => {
    expect(
      boatError(429, { error: "rate_limited", window: "hour", retryAfterSeconds: 412 }, "412"),
    ).toMatchObject({
      code: "rate_limited",
      detailCode: "rate_limited",
      retryAfterSeconds: 412,
    });
    expect(boatError(429, { error: { code: "limit_reached" } }, null)).toMatchObject({
      code: "rate_limited",
      detailCode: "limit_reached",
      retryAfterSeconds: null,
    });
    expect(boatError(429, { error: "member_limit_reached" }, null).code).toBe("rate_limited");
  });

  it("knows when nothing was created", () => {
    expect(boatError(503, { error: "no_ready_machine" }, "5")).toEqual({
      code: "unavailable",
      detailCode: "no_ready_machine",
      outcome: "failed",
      retryAfterSeconds: 5,
    });
    expect(boatError(503, { error: "service_unavailable" }, null).outcome).toBe("unknown");
    expect(boatError(409, { error: "idempotency_in_progress" }, null).outcome).toBe("unknown");
    expect(boatError(500, {}, null)).toMatchObject({
      code: "provider_error",
      outcome: "unknown",
    });
  });
});

describe("leaseStatus", () => {
  it("follows the runner through the setup script", () => {
    expect(leaseStatus(sandbox())).toBe("starting");
    expect(leaseStatus(sandbox({ state: "ready", setupStatus: "pending" }))).toBe("starting");
    expect(leaseStatus(sandbox({ state: "running", setupStatus: "running" }))).toBe("running");
    expect(leaseStatus(sandbox({ state: "idle", setupStatus: "done" }))).toBe("ended");
    // The script fails only when the runner couldn't be installed.
    expect(leaseStatus(sandbox({ state: "ready", setupStatus: "failed" }))).toBe("failed");
  });

  it("tells a stop after the job from a cancel and a sandbox that never got a machine", () => {
    expect(leaseStatus(sandbox({ state: "archived", setupStatus: "done" }))).toBe("ended");
    expect(leaseStatus(sandbox({ state: "archived", setupStatus: "running" }))).toBe("cancelled");
    expect(leaseStatus(sandbox({ state: "cancelled" }))).toBe("failed");
    expect(leaseStatus(sandbox({ state: "error" }))).toBe("failed");
  });
});

describe("status", () => {
  it("finds the sandbox by its lease label", async () => {
    const { calls, ctx } = fake(list(sandbox({ state: "running", setupStatus: "running" })));
    expect(await boat.status(ctx, account, lease.leaseId)).toBe("running");
    expect(calls[0].url).toBe(`${BOAT_API}/sandboxes?label=lease%3D${lease.leaseId}&limit=1`);
  });

  it("is unknown when Boat has no sandbox for the lease, and throws when it can't say", async () => {
    expect(await boat.status(fake(list()).ctx, account, lease.leaseId)).toBe("unknown");
    await expect(boat.status(fake(json(500, {})).ctx, account, lease.leaseId)).rejects.toThrow();
  });

  it("reads the sandbox by the id its start answered with", async () => {
    const { calls, ctx } = fake(json(200, { ok: true, sandbox: sandbox({ state: "idle" }) }));
    expect(await boat.status(ctx, account, lease.leaseId, "bx_23456789")).toBe("starting");
    expect(calls[0].url).toBe(`${BOAT_API}/sandboxes/bx_23456789`);
  });

  it("has ended once Boat deleted the sandbox it started", async () => {
    const gone = json(404, { ok: false, code: "not_found" });
    expect(await boat.status(fake(gone).ctx, account, lease.leaseId, "bx_23456789")).toBe("ended");
  });
});

describe("cancel and release", () => {
  it("stops the lease's sandbox", async () => {
    const { calls, ctx } = fake(list(sandbox({ state: "running" })), json(202, { ok: true }));
    expect(await boat.cancel(ctx, account, lease.leaseId, "not_needed")).toBe("cancelled");
    expect(calls[1].url).toBe(`${BOAT_API}/sandboxes/bx_23456789/stop`);
    expect(calls[1].init.method).toBe("POST");
  });

  it("asks nothing more of a sandbox that already stopped", async () => {
    const { calls, ctx } = fake(list(sandbox({ state: "archived", setupStatus: "done" })));
    expect(await boat.release!(ctx, account, lease.leaseId)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("tries again when the lookup or the stop fails", async () => {
    expect(await boat.release!(fake(json(503, {})).ctx, account, lease.leaseId)).toBe(false);
    const { ctx } = fake(list(sandbox({ state: "idle" })), json(500, {}));
    expect(await boat.release!(ctx, account, lease.leaseId)).toBe(false);
    expect(await boat.cancel(fake(list()).ctx, account, lease.leaseId, "not_needed")).toBe(
      "unknown",
    );
  });

  it("stops the sandbox by its id, and is done once Boat deleted it", async () => {
    const { calls, ctx } = fake(
      json(200, { ok: true, sandbox: sandbox({ state: "running" }) }),
      json(202, { ok: true }),
    );
    expect(await boat.release!(ctx, account, lease.leaseId, "bx_23456789")).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([
      `${BOAT_API}/sandboxes/bx_23456789`,
      `${BOAT_API}/sandboxes/bx_23456789/stop`,
    ]);
    const gone = fake(json(404, { ok: false, code: "not_found" }));
    expect(await boat.cancel(gone.ctx, account, lease.leaseId, "not_needed", "bx_23456789")).toBe(
      "cancelled",
    );
    expect(gone.calls).toHaveLength(1);
  });
});

describe("usage", () => {
  const now = Date.parse("2026-12-19T00:05:00Z");

  it("counts the sandbox's own seconds, final once it stopped", () => {
    expect(
      sandboxUsage(
        sandbox({ state: "archived" }),
        meter({ sandboxType: "large", seconds: 600, billingMultiplier: 2 }),
        now,
      ),
    ).toEqual({
      status: "final",
      as_of: "2026-12-19T00:05:00.000Z",
      lines: [
        {
          item: "machine",
          quantity: "300",
          unit: "machine_second",
          start: "2026-12-19T00:00:00.000Z",
          end: "2026-12-19T00:05:00.000Z",
        },
      ],
    });
  });

  it("accrues while the sandbox is up, and rounds a fraction of a second up", () => {
    const up = sandboxUsage(
      sandbox({ state: "idle" }),
      meter({ seconds: 151, billingMultiplier: 0.5, running: true }),
      now,
    );
    expect(up).toMatchObject({
      status: "accruing",
      lines: [{ quantity: "302", end: null }],
    });
    expect(
      sandboxUsage(
        sandbox({ state: "archived" }),
        meter({ seconds: 100, billingMultiplier: 50 / 9 }),
        now,
      ).lines[0].quantity,
    ).toBe("18");
  });

  it("reads the meter by the sandbox's id, also after Boat deleted it", async () => {
    // As Boat answered for a small CI sandbox that ran about 137 s, then was stopped (deleted).
    const { calls, ctx } = fake(
      json(200, {
        ...meter({
          sandboxType: "small",
          seconds: 398,
          billingMultiplier: 2.9166666666666665,
        }),
        deletedAt: "2026-12-19T00:04:00.000Z",
      }),
    );
    expect(await boat.usage(ctx, account, lease.leaseId, "bx_23456789")).toMatchObject({
      status: "final",
      lines: [{ quantity: "137" }],
    });
    expect(calls.map((c) => c.url)).toEqual([
      `${BOAT_API}/sandboxes/bx_23456789/usage?include=deletedAt`,
    ]);
  });

  it("accrues while the meter runs, and asks the sandbox's state once it stops", async () => {
    const running = fake(json(200, meter({ running: true, deletedAt: null })));
    expect(await boat.usage(running.ctx, account, lease.leaseId, "bx_23456789")).toMatchObject({
      status: "accruing",
    });
    expect(running.calls).toHaveLength(1);
    const idle = fake(
      json(200, meter({ deletedAt: null })),
      json(200, { ok: true, sandbox: sandbox({ state: "idle" }) }),
    );
    expect(await boat.usage(idle.ctx, account, lease.leaseId, "bx_23456789")).toMatchObject({
      status: "accruing",
    });
    expect(idle.calls[1].url).toBe(`${BOAT_API}/sandboxes/bx_23456789`);
  });

  it("finds a lease without an id by its label", async () => {
    const { calls, ctx } = fake(list(sandbox({ state: "archived" })), json(200, meter()));
    expect(await boat.usage(ctx, account, lease.leaseId)).toMatchObject({
      status: "final",
    });
    expect(calls[1].url).toBe(`${BOAT_API}/sandboxes/bx_23456789/usage?include=deletedAt`);
  });

  it("is null when Boat has no sandbox for the lease", async () => {
    expect(await boat.usage(fake(list()).ctx, account, lease.leaseId)).toBeNull();
  });
});
