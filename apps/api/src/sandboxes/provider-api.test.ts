import { describe, expect, it } from "vitest";
import type { Env } from "../env.ts";
import type { SandboxSpec } from "./adapter.ts";
import {
  cancelRunner,
  customerId,
  providerApiConfig,
  runnerStatus,
  runnerUsage,
  startBody,
  startOutcome,
  startRunner,
  type ProviderApiAccount,
} from "./provider-api.ts";

const spec: SandboxSpec = {
  jitConfig: "jit-secret",
  cpus: 4,
  memoryMiB: 8192,
  timeoutMs: 60 * 60_000,
  docker: false,
  cache: null,
  workspaceId: "ws_1",
  jobId: 7,
  repo: "acme/api",
  runId: 99,
  runAttempt: 2,
};

const account: ProviderApiAccount = {
  provider: "mock",
  baseUrl: "https://mock.example.com/v1",
  key: "sk_test",
  customer: "cus_abc",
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
  return { calls, fetcher };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("providerApiConfig", () => {
  it("needs an HTTPS URL and a key", () => {
    const env = { MOCK_PROVIDER_API_URL: "https://m.example.com/", MOCK_PROVIDER_API_KEY: "k" };
    expect(providerApiConfig(env as Env, "mock")).toEqual({
      baseUrl: "https://m.example.com",
      key: "k",
    });
    expect(providerApiConfig({ ...env, MOCK_PROVIDER_API_URL: "http://x" } as Env, "mock")).toBe(
      null,
    );
    expect(providerApiConfig({ MOCK_PROVIDER_API_URL: "https://x" } as Env, "mock")).toBe(null);
    expect(providerApiConfig(env as Env, "modal")).toBe(null);
  });
});

describe("customerId", () => {
  it("is stable per workspace and differs per provider", async () => {
    const a = await customerId("mock", "ws_1");
    expect(a).toMatch(/^cus_[0-9a-f]{24}$/);
    expect(await customerId("mock", "ws_1")).toBe(a);
    expect(await customerId("luxor", "ws_1")).not.toBe(a);
    expect(a).not.toContain("ws_1");
  });
});

describe("startBody", () => {
  it("sends the shape, the customer and the runner, never a billing object", () => {
    const body = startBody(spec, "req_1", "cus_abc", Date.parse("2026-12-11T00:00:00Z"));
    expect(body).toEqual({
      request_id: "req_1",
      customer: "cus_abc",
      os: "linux",
      arch: "x64",
      cpus: 4,
      memory_gb: 8,
      repository: "acme/api",
      workflow_run_id: 99,
      run_attempt: 2,
      jit_config: "jit-secret",
      expires_at: "2026-12-11T00:05:00.000Z",
      max_runtime_seconds: 3600,
    });
  });
});

describe("startOutcome", () => {
  it.each([
    [202, { rate: "mock-4vcpu-linux", runner_id: "vm_1" }, { ok: true }],
    [202, { status: "starting" }, { ok: false, reason: "error" }],
    [429, { error: { code: "full" } }, { ok: false, reason: "full" }],
    [503, null, { ok: false, reason: "full" }],
    [422, { error: { code: "size_unavailable" } }, { ok: false, reason: "error" }],
    [402, { error: { code: "payment_required" } }, { ok: false, reason: "error" }],
    [401, null, { ok: false, reason: "auth" }],
    [500, null, { ok: false, reason: "error" }],
  ])("maps %i", (status, body, expected) => {
    expect(startOutcome(status, body)).toMatchObject(expected);
  });

  it("names the provider's error code", () => {
    const outcome = startOutcome(422, { error: { code: "size_unavailable" } });
    expect(!outcome.ok && outcome.message).toContain("size_unavailable");
  });
});

describe("startRunner", () => {
  it("sends the key and the request id as the idempotency key", async () => {
    const { calls, fetcher } = fake(json(202, { rate: "mock-4vcpu-linux" }));
    const result = await startRunner(account, spec, { fetcher, requestId: "req_1" });
    expect(result.outcome).toEqual({ ok: true, rate: "mock-4vcpu-linux", runnerId: null });
    expect(calls[0].url).toBe("https://mock.example.com/v1/runners");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk_test");
    expect(headers["idempotency-key"]).toBe("req_1");
    expect(JSON.parse(String(calls[0].init.body)).request_id).toBe("req_1");
  });

  it("retries once with the same request id when the first try drops", async () => {
    const { calls, fetcher } = fake(new Error("reset"), json(202, { rate: "r" }));
    const result = await startRunner(account, spec, { fetcher, requestId: "req_1" });
    expect(result.outcome.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => (c.init.headers as Record<string, string>)["idempotency-key"])).toEqual(
      ["req_1", "req_1"],
    );
  });

  it("gives up after two failed tries", async () => {
    const { calls, fetcher } = fake(new Error("reset"), new Error("reset"), json(202, {}));
    const result = await startRunner(account, spec, { fetcher });
    expect(result.outcome).toMatchObject({ ok: false, reason: "error" });
    expect(calls).toHaveLength(2);
  });

  it("doesn't retry an answer, only a failed call", async () => {
    const { calls, fetcher } = fake(json(429, {}));
    const result = await startRunner(account, spec, { fetcher });
    expect(result.outcome).toMatchObject({ ok: false, reason: "full" });
    expect(calls).toHaveLength(1);
  });

  it("doesn't retry once the budget is spent", async () => {
    let t = 0;
    const { calls, fetcher } = fake(new Error("timeout"), json(202, { rate: "r" }));
    const slow = (async (url: string, init: RequestInit) => {
      t += 10_000;
      return fetcher(url, init);
    }) as unknown as typeof fetch;
    const result = await startRunner(account, spec, { fetcher: slow, now: () => t });
    expect(result.outcome.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("reads and cancel", () => {
  it("reads status, treating 404 as unknown", async () => {
    const { fetcher } = fake(json(200, { status: "running" }), json(404, {}));
    expect(await runnerStatus(account, "req_1", fetcher)).toBe("running");
    expect(await runnerStatus(account, "req_1", fetcher)).toBe("unknown");
  });

  it("cancels with a reason, and tells a cancel from a runner it has no record of", async () => {
    const { calls, fetcher } = fake(json(200, {}), json(404, {}), json(500, {}));
    expect(await cancelRunner(account, "req_1", "not_online", fetcher)).toBe("cancelled");
    expect(await cancelRunner(account, "req_1", "job_taken", fetcher)).toBe("unknown");
    expect(await cancelRunner(account, "req_1", "job_taken", fetcher)).toBe(false);
    expect(calls[0].init.method).toBe("DELETE");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ reason: "not_online" });
  });

  it("sends a refused cancel again without a reason", async () => {
    const refused = json(400, { error: { code: "bad_request", message: "unknown reason" } });
    const { calls, fetcher } = fake(refused, json(200, {}));
    expect(await cancelRunner(account, "req_1", "not_needed", fetcher)).toBe("cancelled");
    expect(calls).toHaveLength(2);
    expect(calls[1].init.method).toBe("DELETE");
    expect(calls[1].init.body).toBeUndefined();
  });

  it("doesn't send a 404 or a 5xx again", async () => {
    const { calls, fetcher } = fake(json(404, {}), json(503, {}));
    expect(await cancelRunner(account, "req_1", "not_needed", fetcher)).toBe("unknown");
    expect(await cancelRunner(account, "req_1", "not_needed", fetcher)).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("reads usage", async () => {
    const usage = { status: "final", rate: "r", billed_seconds: 384 };
    const { calls, fetcher } = fake(json(200, usage), json(404, {}));
    expect(await runnerUsage(account, "req_1", fetcher)).toEqual(usage);
    expect(await runnerUsage(account, "req_1", fetcher)).toBe(null);
    expect(calls[0].url).toBe("https://mock.example.com/v1/runners/req_1/usage");
  });

  it("ignores an answer body over 64 KB", async () => {
    const big = JSON.stringify({
      status: "final",
      rate: "r",
      billed_seconds: 1,
      pad: "x".repeat(70_000),
    });
    const { fetcher } = fake(new Response(big, { status: 200 }));
    expect(await runnerUsage(account, "req_1", fetcher)).toBe(null);
  });
});
