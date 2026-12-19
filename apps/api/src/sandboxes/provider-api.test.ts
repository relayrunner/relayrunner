import { describe, expect, it } from "vitest";
import type { Env } from "../env.ts";
import type { SandboxSpec } from "./adapter.ts";
import { startAnswer } from "@relayrunner/provider-adapter/provider-api";
import {
  customerId,
  LEASE_ID,
  leaseFor,
  newRequestId,
  providerApiConfig,
  sandboxFailure,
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

describe("leaseFor", () => {
  it("leases the job's size and runner, with the expiry and max runtime", () => {
    const lease = leaseFor(
      { ...spec, runnerName: "relayrunner-mock-abc" },
      "lse-1",
      "cus-abc",
      Date.parse("2026-12-11T00:00:00Z"),
    );
    expect(lease).toEqual({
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
    });
  });
});

describe("sandboxFailure", () => {
  it.each([
    [503, { error: { code: "unavailable", outcome: "failed" } }, "full"],
    [429, null, "full"],
    [422, { error: { code: "unsupported", outcome: "failed" } }, "error"],
    [402, { error: { code: "quota_exceeded", outcome: "failed" } }, "error"],
    [401, null, "auth"],
    [403, { error: { code: "forbidden", outcome: "failed" } }, "auth"],
    [500, null, "error"],
  ])("maps %i", (status, body, reason) => {
    const result = startAnswer(status, body);
    if (result.ok) throw new Error("accepted");
    expect(sandboxFailure(result)).toMatchObject({ ok: false, reason });
  });

  it("reads an unanswered start as an error", () => {
    expect(sandboxFailure({ ok: false, refusal: null, message: "no answer" })).toEqual({
      ok: false,
      reason: "error",
      message: "no answer",
    });
  });
});
