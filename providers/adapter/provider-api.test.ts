import { describe, expect, it } from "vitest";
import { type AdapterContext, type Lease, leaseCancelled } from "./index.ts";
import {
  apiError,
  leaseBody,
  providerApiAdapter,
  startAnswer,
  type ApiAccount,
} from "./provider-api.ts";

const apiAdapter = providerApiAdapter();

const account: ApiAccount = { baseUrl: "https://mock.example.com/v1", key: "sk_test" };

const lease: Lease = {
  leaseId: "lse-1",
  customer: "cus-abc",
  shape: { os: "linux", arch: "x64", cpus: 4, memoryGib: 8 },
  github: {
    repository: "acme/api",
    workflowRunId: 99,
    runAttempt: 2,
    workflowJobId: 7,
    runnerName: "relayrunner-mock-abc",
    jitConfig: "jit-secret",
  },
  expiresAt: "2026-12-11T00:05:00.000Z",
  maxRuntimeSeconds: 3600,
};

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
  const ctx: AdapterContext = { fetch: fetcher, now: Date.now };
  return { calls, ctx };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const accepted = (over: Record<string, unknown> = {}) => ({
  lease_id: "lse-1",
  customer: "cus-abc",
  status: "starting",
  provider_ref: "vm_1",
  accepted_at: "2026-12-16T00:00:01Z",
  ...over,
});

describe("leaseBody", () => {
  it("sends the shape and the GitHub runner, never rates or a billing object", () => {
    expect(leaseBody(lease)).toEqual({
      lease_id: "lse-1",
      customer: "cus-abc",
      shape: { os: "linux", arch: "x64", cpus: 4, memory_gib: 8 },
      github: {
        repository: "acme/api",
        workflow_run_id: 99,
        run_attempt: 2,
        workflow_job_id: 7,
        runner_name: "relayrunner-mock-abc",
        jit_config: "jit-secret",
      },
      expires_at: "2026-12-11T00:05:00.000Z",
      max_runtime_seconds: 3600,
    });
  });
});

describe("startAnswer", () => {
  it("accepts a 202 without a rate: the lease is priced before the provider is asked", () => {
    expect(startAnswer(202, accepted())).toEqual({
      ok: true,
      providerRef: "vm_1",
      acceptedAt: "2026-12-16T00:00:01Z",
    });
    // A provider still on the earlier draft may name rates: they're ignored.
    const older = accepted({ rates: [{ item: "machine", rate: "other", allocated: "1" }] });
    expect(startAnswer(202, older)).toMatchObject({ ok: true });
    expect(startAnswer(202, null)).toEqual({ ok: true, providerRef: null, acceptedAt: null });
  });

  it("refuses with the contract's code, and another 2xx as rate_not_accepted", () => {
    expect(startAnswer(503, { error: { code: "unavailable", outcome: "failed" } })).toMatchObject({
      ok: false,
      refusal: { code: "unavailable", outcome: "failed" },
    });
    expect(startAnswer(201, {})).toMatchObject({
      ok: false,
      refusal: { code: "provider_error", detailCode: "rate_not_accepted" },
    });
    const detail = startAnswer(422, {
      error: { code: "unsupported", outcome: "failed", detail_code: "image_unavailable" },
    });
    expect(!detail.ok && detail.message).toContain("image_unavailable");
  });
});

describe("apiError", () => {
  it("reads the contract's error, and an unknown or missing one as provider_error/unknown", () => {
    expect(
      apiError(409, {
        error: {
          code: "conflict",
          outcome: "failed",
          detail_code: "lease_cancelled",
          retry_after_seconds: 5,
        },
      }),
    ).toEqual({
      code: "conflict",
      outcome: "failed",
      detailCode: "lease_cancelled",
      retryAfterSeconds: 5,
    });
    expect(apiError(500, { error: { code: "made_up", outcome: "failed" } })).toMatchObject({
      code: "provider_error",
      outcome: "unknown",
    });
    expect(apiError(502, "<html>")).toMatchObject({ code: "provider_error", outcome: "unknown" });
    expect(apiError(401, null)).toMatchObject({ code: "unauthenticated" });
    expect(apiError(429, null)).toMatchObject({ code: "rate_limited" });
  });

  it("knows a lease the provider already cancelled", () => {
    const body = { error: { code: "conflict", outcome: "failed", detail_code: "lease_cancelled" } };
    expect(leaseCancelled(startAnswer(409, body))).toBe(true);
    expect(leaseCancelled(startAnswer(409, { error: { code: "conflict" } }))).toBe(false);
    expect(leaseCancelled({ ok: false, refusal: null, message: "" })).toBe(false);
  });
});

describe("start", () => {
  it("sends the key and the lease id as the idempotency key", async () => {
    const { calls, ctx } = fake(json(202, accepted()));
    expect(await apiAdapter.start(ctx, account, lease)).toEqual({
      ok: true,
      providerRef: "vm_1",
      acceptedAt: "2026-12-16T00:00:01Z",
    });
    expect(calls[0]!.url).toBe("https://mock.example.com/v1/runners");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk_test");
    expect(headers["idempotency-key"]).toBe("lse-1");
    expect(JSON.parse(String(calls[0]!.init.body)).lease_id).toBe("lse-1");
  });

  it("retries once with the same lease id when the first try drops", async () => {
    const { calls, ctx } = fake(new Error("reset"), json(202, accepted()));
    expect((await apiAdapter.start(ctx, account, lease)).ok).toBe(true);
    expect(calls.map((c) => (c.init.headers as Record<string, string>)["idempotency-key"])).toEqual(
      ["lse-1", "lse-1"],
    );
  });

  it("gives up after two failed tries, as unanswered", async () => {
    const { calls, ctx } = fake(new Error("reset"), new Error("reset"), json(202, {}));
    expect(await apiAdapter.start(ctx, account, lease)).toMatchObject({ ok: false, refusal: null });
    expect(calls).toHaveLength(2);
  });

  it("doesn't retry an answer, only a failed call", async () => {
    const { calls, ctx } = fake(json(429, {}));
    expect(await apiAdapter.start(ctx, account, lease)).toMatchObject({
      ok: false,
      refusal: { code: "rate_limited" },
    });
    expect(calls).toHaveLength(1);
  });

  it("doesn't retry once the budget is spent", async () => {
    let t = 0;
    const { calls, ctx } = fake(new Error("timeout"), json(202, accepted()));
    const slow: AdapterContext = {
      fetch: (async (url: string, init: RequestInit) => {
        t += 10_000;
        return ctx.fetch(url, init);
      }) as unknown as typeof fetch,
      now: () => t,
    };
    expect((await apiAdapter.start(slow, account, lease)).ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("status, cancel and usage", () => {
  it("reads status, treating 404 as unknown", async () => {
    const { ctx } = fake(json(200, { status: "running" }), json(404, {}));
    expect(await apiAdapter.status(ctx, account, "lse-1")).toBe("running");
    expect(await apiAdapter.status(ctx, account, "lse-1")).toBe("unknown");
  });

  it("cancels with the reason in the query, and tells a cancel from a lease it has no record of", async () => {
    const { calls, ctx } = fake(json(200, {}), json(404, {}), json(500, {}));
    expect(await apiAdapter.cancel(ctx, account, "lse-1", "not_online")).toBe("cancelled");
    expect(await apiAdapter.cancel(ctx, account, "lse-1", "job_taken")).toBe("unknown");
    expect(await apiAdapter.cancel(ctx, account, "lse-1", "job_taken")).toBe(false);
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(calls[0]!.url).toBe("https://mock.example.com/v1/runners/lse-1?reason=not_online");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("calls paths under the base URL as given, without adding /v1", async () => {
    const { calls, ctx } = fake(json(200, { status: "running" }));
    await apiAdapter.status(ctx, { ...account, baseUrl: "https://mock.example.com/rr" }, "lse-1");
    expect(calls[0]!.url).toBe("https://mock.example.com/rr/runners/lse-1");
  });

  it("reads usage", async () => {
    const usage = {
      lease_id: "lse-1",
      status: "final",
      lines: [{ item: "machine", quantity: "384", unit: "machine_second" }],
    };
    const { calls, ctx } = fake(json(200, usage), json(404, {}), json(200, { status: "final" }));
    expect(await apiAdapter.usage(ctx, account, "lse-1")).toEqual(usage);
    expect(await apiAdapter.usage(ctx, account, "lse-1")).toBe(null);
    expect(await apiAdapter.usage(ctx, account, "lse-1")).toBe(null);
    expect(calls[0]!.url).toBe("https://mock.example.com/v1/runners/lse-1/usage");
  });

  it("ignores an answer body over 64 KB", async () => {
    const big = JSON.stringify({ status: "final", lines: [], pad: "x".repeat(70_000) });
    const { ctx } = fake(new Response(big, { status: 200 }));
    expect(await apiAdapter.usage(ctx, account, "lse-1")).toBe(null);
  });
});
