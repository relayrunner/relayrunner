import { describe, expect, it } from "vitest";
import type { Env } from "../env.ts";
import { createDb } from "../db/index.ts";
import { createTestEnv } from "../testing.ts";
import type { SandboxSpec } from "./adapter.ts";
import {
  apiError,
  cancelRunner,
  customerId,
  providerApiTerms,
  LEASE_ID,
  leaseCancelled,
  newRequestId,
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
const ACCEPT = { accept: ["mock-2vcpu-linux", "mock-4vcpu-linux"] };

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
    expect(a).toMatch(/^cus-[0-9a-f]{24}$/);
    expect(await customerId("mock", "ws_1")).toBe(a);
    expect(await customerId("luxor", "ws_1")).not.toBe(a);
    expect(a).not.toContain("ws_1");
  });
});

describe("newRequestId", () => {
  it("is a lease id: lse- and a lowercase ULID, ordered by time", () => {
    const a = newRequestId(Date.parse("2026-12-16T00:00:00Z"));
    const b = newRequestId(Date.parse("2026-12-16T00:00:01Z"));
    expect(a).toMatch(LEASE_ID);
    expect(b).toMatch(LEASE_ID);
    expect(a.slice(4, 14) < b.slice(4, 14)).toBe(true);
  });
});

const accept = ["mock-2vcpu-linux", "mock-4vcpu-linux"];

describe("startBody", () => {
  it("sends the shape and the GitHub runner, never rates or a billing object", () => {
    const body = startBody(
      { ...spec, runnerName: "relayrunner-mock-abc" },
      "lse-1",
      "cus-abc",
      Date.parse("2026-12-11T00:00:00Z"),
    );
    expect(body).toEqual({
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

const accepted = (over: Record<string, unknown> = {}) => ({
  lease_id: "lse-1",
  customer: "cus-abc",
  status: "starting",
  rates: [{ item: "machine", rate: "mock-4vcpu-linux", allocated: "1" }],
  provider_ref: "vm_1",
  accepted_at: "2026-12-16T00:00:01Z",
  ...over,
});

describe("startOutcome", () => {
  it("refuses a rate other than the cheapest row that fits, when we know it", () => {
    expect(startOutcome(202, accepted(), accept, ["mock-4vcpu-linux"])).toMatchObject({ ok: true });
    expect(startOutcome(202, accepted(), accept, ["mock-2vcpu-linux"])).toMatchObject({
      ok: false,
      message: expect.stringContaining("cheapest row that fits"),
    });
  });

  it.each([
    [202, accepted(), { ok: true, rate: "mock-4vcpu-linux", allocated: "1", providerRef: "vm_1" }],
    [202, { status: "starting" }, { ok: false, reason: "error" }],
    [202, accepted({ rates: [{ item: "machine", rate: "other", allocated: "1" }] }), { ok: false }],
    [
      202,
      accepted({ rates: [{ item: "cpu", rate: "mock-4vcpu-linux", allocated: "4" }] }),
      { ok: false },
    ],
    [
      202,
      accepted({ rates: [{ item: "machine", rate: "mock-4vcpu-linux", allocated: 1 }] }),
      { ok: false },
    ],
    [503, { error: { code: "unavailable", outcome: "failed" } }, { ok: false, reason: "full" }],
    [429, null, { ok: false, reason: "full" }],
    [422, { error: { code: "unsupported", outcome: "failed" } }, { ok: false, reason: "error" }],
    [402, { error: { code: "quota_exceeded", outcome: "failed" } }, { ok: false, reason: "error" }],
    [401, null, { ok: false, reason: "auth" }],
    [403, { error: { code: "forbidden", outcome: "failed" } }, { ok: false, reason: "auth" }],
    [500, null, { ok: false, reason: "error" }],
  ])("maps %i", (status, body, expected) => {
    expect(startOutcome(status, body, accept)).toMatchObject(expected);
  });

  it("names the provider's detail code, else its code", () => {
    const detail = startOutcome(
      422,
      { error: { code: "unsupported", outcome: "failed", detail_code: "image_unavailable" } },
      accept,
    );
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
  });

  it("knows a lease the provider already cancelled", () => {
    const body = { error: { code: "conflict", outcome: "failed", detail_code: "lease_cancelled" } };
    expect(leaseCancelled({ status: 409, body })).toBe(true);
    expect(leaseCancelled({ status: 409, body: { error: { code: "conflict" } } })).toBe(false);
    expect(leaseCancelled(null)).toBe(false);
  });
});

describe("startRunner", () => {
  it("sends the key and the request id as the idempotency key", async () => {
    const { calls, fetcher } = fake(json(202, accepted()));
    const result = await startRunner(account, spec, { fetcher, requestId: "req_1", ...ACCEPT });
    expect(result.outcome).toEqual({
      ok: true,
      rate: "mock-4vcpu-linux",
      allocated: "1",
      providerRef: "vm_1",
      acceptedAt: "2026-12-16T00:00:01Z",
    });
    expect(calls[0].url).toBe("https://mock.example.com/v1/runners");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk_test");
    expect(headers["idempotency-key"]).toBe("req_1");
    expect(JSON.parse(String(calls[0].init.body)).lease_id).toBe("req_1");
  });

  it("retries once with the same request id when the first try drops", async () => {
    const { calls, fetcher } = fake(new Error("reset"), json(202, accepted()));
    const result = await startRunner(account, spec, { fetcher, requestId: "req_1", ...ACCEPT });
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
    const { calls, fetcher } = fake(new Error("timeout"), json(202, accepted()));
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

  it("cancels with the reason in the query, and tells a cancel from a runner it has no record of", async () => {
    const { calls, fetcher } = fake(json(200, {}), json(404, {}), json(500, {}));
    expect(await cancelRunner(account, "req_1", "not_online", fetcher)).toBe("cancelled");
    expect(await cancelRunner(account, "req_1", "job_taken", fetcher)).toBe("unknown");
    expect(await cancelRunner(account, "req_1", "job_taken", fetcher)).toBe(false);
    expect(calls[0].init.method).toBe("DELETE");
    expect(calls[0].url).toBe("https://mock.example.com/v1/runners/req_1?reason=not_online");
    expect(calls[0].init.body).toBeUndefined();
    expect(calls).toHaveLength(3);
  });

  it("puts paths under /v1 on a base URL saved without it", async () => {
    const { calls, fetcher } = fake(json(200, { status: "running" }));
    await runnerStatus({ ...account, baseUrl: "https://mock.example.com" }, "req_1", fetcher);
    expect(calls[0].url).toBe("https://mock.example.com/v1/runners/req_1");
  });

  it("reads the api block of the provider's price file", async () => {
    const env = await createTestEnv();
    const db = createDb(env.DB);
    await env.DB.prepare(
      "insert or replace into provider (id, name, summary, labels, prefixes, status, price_url, updated_by, updated_at) values ('mock', 'Mock', '', '', '[]', 'live', 'https://mock.example.com/.well-known/runner-prices.json', 'ops', 0)",
    ).run();
    const file = {
      version: 2,
      api: { spec_version: "1.0", usage_final_within_seconds: 600 },
      prices: [],
    };
    const { calls, fetcher } = fake(json(200, file), json(404, {}));
    expect(await providerApiTerms(db, "mock", fetcher)).toEqual({
      specVersion: "1.0",
      finalWithinSeconds: 600,
      maxRuntimeSeconds: null,
    });
    expect(calls[0].url).toBe("https://mock.example.com/.well-known/runner-prices.json");
    expect(await providerApiTerms(db, "mock", fetcher)).toBe(null);
    expect(await providerApiTerms(db, "nobody", fetcher)).toBe(null);
  });

  it("reads usage", async () => {
    const usage = {
      lease_id: "req_1",
      status: "final",
      lines: [{ item: "machine", rate: "r", quantity: "384", unit: "machine_second" }],
    };
    const { calls, fetcher } = fake(
      json(200, usage),
      json(404, {}),
      json(200, { status: "final" }),
    );
    expect(await runnerUsage(account, "req_1", fetcher)).toEqual(usage);
    expect(await runnerUsage(account, "req_1", fetcher)).toBe(null);
    expect(await runnerUsage(account, "req_1", fetcher)).toBe(null);
    expect(calls[0].url).toBe("https://mock.example.com/v1/runners/req_1/usage");
  });

  it("ignores an answer body over 64 KB", async () => {
    const big = JSON.stringify({
      status: "final",
      lines: [],
      pad: "x".repeat(70_000),
    });
    const { fetcher } = fake(new Response(big, { status: 200 }));
    expect(await runnerUsage(account, "req_1", fetcher)).toBe(null);
  });
});
