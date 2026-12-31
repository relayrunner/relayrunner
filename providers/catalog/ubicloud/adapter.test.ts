import type { AdapterAccount, AdapterContext, Lease } from "@relayrunner/provider-adapter";
import { describe, expect, it } from "vitest";
import ubicloud, {
  credentials,
  initScript,
  leaseStatus,
  sizeFor,
  startRefusal,
  UBICLOUD_API,
  vmBody,
} from "./adapter.ts";
import prices from "./prices.json" with { type: "json" };

const PROJECT = "pj1234ab9eyt7jd4zmwby6ymd3";
const account: AdapterAccount = { key: `${PROJECT}:pat-test-secret`, customer: "cus-abc" };

const lease: Lease = {
  leaseId: "lse-01jfy3c6m4a2b3c4d5e6f7g8h9",
  customer: "cus-abc",
  shape: { os: "linux", arch: "x64", cpus: 2, memoryGib: 4 },
  github: { repository: "acme/api", jitConfig: "aml0LXNlY3JldA==" },
  expiresAt: "2026-12-29T00:05:00.000Z",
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
  const ctx: AdapterContext = { fetch: fetcher, now: () => Date.parse("2026-12-29T00:01:00Z") };
  return { calls, ctx };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gone = () => json(404, { error: { code: 404, type: "ResourceNotFound" } });
const deleted = () => new Response(null, { status: 204 });
const invalid = (details: Record<string, unknown>) =>
  json(400, {
    error: { code: 400, type: "InvalidRequest", message: "Validation failed", details },
  });

const VM_URL = `${UBICLOUD_API}/project/${PROJECT}/location/us-east-a2/vm/${lease.leaseId}`;

describe("sizeFor", () => {
  it("picks the smallest size with the cpus and the memory", () => {
    expect(sizeFor(lease.shape)).toBe("standard-2");
    expect(sizeFor({ ...lease.shape, cpus: 3 })).toBe("standard-4");
    expect(sizeFor({ ...lease.shape, memoryGib: 32 })).toBe("standard-8");
  });

  it("is null for a machine Ubicloud doesn't have", () => {
    expect(sizeFor({ ...lease.shape, cpus: 61 })).toBeNull();
    expect(sizeFor({ ...lease.shape, arch: "arm64" })).toBeNull();
    expect(sizeFor({ ...lease.shape, os: "macos" })).toBeNull();
  });

  it("has a price for every size it starts, and starts every size it prices", () => {
    const machines = prices.prices.filter((price) => price.item === "machine");
    expect(machines).toHaveLength(6);
    for (const { rate, shape } of machines)
      expect(
        `vm-${sizeFor({ ...lease.shape, cpus: shape.cpus!, memoryGib: shape.memory_gib! })}`,
      ).toBe(rate);
  });
});

describe("credentials", () => {
  const both = { project: PROJECT, token: "pat-test-secret" };
  it.each([
    account.key,
    ` ${PROJECT} pat-test-secret\n`,
    `https://console.ubicloud.com/project/${PROJECT}/token:pat-test-secret`,
  ])("reads the project and the token in %j", (key) => {
    expect(credentials(key)).toEqual(both);
  });

  it.each(["", "pat-test-secret", PROJECT, `${PROJECT}:`, "pj123:pat-test-secret"])(
    "is null for %j",
    (key) => {
      expect(credentials(key)).toBeNull();
    },
  );
});

describe("vmBody", () => {
  it("carries the JIT config as the SSH key's comment, not in the script", () => {
    const body = vmBody(lease)!;
    expect(body).toMatchObject({
      size: "standard-2",
      boot_image: "relayrunner-ubuntu-2404@latest",
      unix_user: "runner",
      enable_ip4: true,
    });
    expect(body.public_key).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=* aml0LXNlY3JldA==$/);
    expect(body.init_script).not.toContain(lease.github.jitConfig);
  });

  it("keeps the script inside Ubicloud's 2,000 characters", () => {
    expect(initScript(999_999).length).toBeLessThanOrEqual(2000);
    expect(initScript(1800)).toContain("RuntimeMaxSec=1800 ");
  });

  it("pipes no download into a shell, which the firewall in front of Ubicloud's API blocks", () => {
    expect(initScript(1800)).not.toMatch(/(curl|wget)[^|\n]*\|\s*(ba)?sh\b/);
  });
});

describe("start", () => {
  it("makes a VM named after the lease", async () => {
    const { calls, ctx } = fake(json(200, { id: "vm1", state: "creating" }));
    expect(await ubicloud.start(ctx, account, lease)).toEqual({
      ok: true,
      providerRef: lease.leaseId,
      acceptedAt: "2026-12-29T00:01:00.000Z",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: VM_URL,
      init: { method: "POST", headers: { authorization: "Bearer pat-test-secret" } },
    });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(vmBody(lease));
  });

  it.each([
    ["our image", { boot_image: "Selected machine image is not available" }],
    ["a ready version of it", { machine_image: 'Version "latest" does not exist' }],
  ])("starts from plain Ubuntu in a project without %s", async (_missing, details) => {
    const { calls, ctx } = fake(invalid(details), json(200, { id: "vm1", state: "creating" }));
    expect(await ubicloud.start(ctx, account, lease)).toMatchObject({ ok: true });
    expect(calls.map(({ url }) => url)).toEqual([VM_URL, VM_URL]);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual(vmBody(lease, "ubuntu-noble"));
  });

  it("refuses a shape, or a key without its project, without calling Ubicloud", async () => {
    const { calls, ctx } = fake();
    const shape = { ...lease.shape, os: "windows" };
    expect(await ubicloud.start(ctx, account, { ...lease, shape })).toMatchObject({
      refusal: { code: "unsupported", detailCode: "size_unavailable", outcome: "failed" },
    });
    expect(await ubicloud.start(ctx, { ...account, key: "pat-only" }, lease)).toMatchObject({
      refusal: { code: "unauthenticated", detailCode: "project_missing", outcome: "failed" },
    });
    expect(calls).toHaveLength(0);
  });

  it("has no refusal when Ubicloud never answered, or not with a VM", async () => {
    const dropped = await ubicloud.start(fake(new Error("reset")).ctx, account, lease);
    expect(dropped).toMatchObject({ ok: false, refusal: null });
    const { ctx } = fake(new Response("<html>", { status: 200 }));
    expect(await ubicloud.start(ctx, account, lease)).toMatchObject({ ok: false, refusal: null });
  });

  it("never puts the token or the JIT config in a refusal's message", async () => {
    const { ctx } = fake(invalid({ public_key: `bad key ${lease.github.jitConfig}` }));
    const text = JSON.stringify(await ubicloud.start(ctx, account, lease));
    expect(text).toContain("InvalidRequest");
    expect(text).not.toMatch(/aml0|pat-test/);
  });
});

describe("startRefusal", () => {
  const of = (
    status: number,
    details?: Record<string, unknown>,
    retryAfter: string | null = null,
  ) => startRefusal({ status, body: details && { error: { details } }, retryAfter });

  it.each([
    [400, "invalid_request", "failed"],
    [401, "unauthenticated", "failed"],
    [403, "forbidden", "failed"],
    [409, "conflict", "unknown"],
    [419, "unauthenticated", "failed"],
    [429, "rate_limited", "failed"],
    [500, "provider_error", "unknown"],
    [503, "unavailable", "failed"],
  ] as const)("reads %i as %s", (status, code, outcome) => {
    expect(of(status)).toEqual({ code, detailCode: null, outcome, retryAfterSeconds: null });
  });

  it("tells a full project, a missing card and a taken name from a bad request", () => {
    const size = "Insufficient quota for requested size. Requested vCPU count: 2";
    expect(of(400, { size })).toMatchObject({ code: "rate_limited", outcome: "failed" });
    expect(of(400, { size: '"standard-3" is not a valid size' }).code).toBe("invalid_request");
    expect(of(400, { billing_info: "missing" }).code).toBe("quota_exceeded");
    expect(of(400, { name: ["is already taken"] })).toMatchObject({
      code: "conflict",
      outcome: "unknown",
    });
  });

  it("takes the wait from the header", () => {
    expect(of(429, undefined, "15").retryAfterSeconds).toBe(15);
  });
});

describe("status", () => {
  it.each([
    ["creating", "starting"],
    ["waiting for capacity", "starting"],
    ["running", "running"],
    ["no capacity available", "failed"],
    ["stopped", "failed"],
    ["deleting", "ended"],
  ] as const)("reads %s as %s", (state, status) => {
    expect(leaseStatus(state)).toBe(status);
  });

  it("tells a deleted VM from one never made by the ref", async () => {
    const { calls, ctx } = fake(gone(), gone());
    expect(await ubicloud.status(ctx, account, lease.leaseId, lease.leaseId)).toBe("ended");
    expect(await ubicloud.status(ctx, account, lease.leaseId)).toBe("unknown");
    expect(calls[0]!.url).toBe(VM_URL);
  });

  it("throws when Ubicloud can't say", async () => {
    const { ctx } = fake(json(500, {}));
    await expect(ubicloud.status(ctx, account, lease.leaseId)).rejects.toThrow(
      "Ubicloud answered 500",
    );
  });
});

describe("cancel and release", () => {
  it("deletes the VM", async () => {
    const { calls, ctx } = fake(deleted(), deleted());
    expect(await ubicloud.release!(ctx, account, lease.leaseId)).toBe(true);
    expect(await ubicloud.cancel(ctx, account, lease.leaseId, "not_needed", lease.leaseId)).toBe(
      "cancelled",
    );
    for (const call of calls)
      expect(call).toMatchObject({ url: VM_URL, init: { method: "DELETE" } });
  });

  // Ubicloud answers 204 to deleting a VM it never had.
  it("looks for the VM first when the start never answered", async () => {
    const cancel = (ctx: AdapterContext) =>
      ubicloud.cancel(ctx, account, lease.leaseId, "not_needed");
    expect(await cancel(fake(gone()).ctx)).toBe("unknown");
    expect(await cancel(fake(json(200, { state: "creating" }), deleted()).ctx)).toBe("cancelled");
  });

  it("has RelayRunner try again after an error", async () => {
    const failing = () => fake(json(500, {})).ctx;
    expect(await ubicloud.release!(failing(), account, lease.leaseId)).toBe(false);
    expect(
      await ubicloud.cancel(failing(), account, lease.leaseId, "not_needed", lease.leaseId),
    ).toBe(false);
    expect(await ubicloud.release!(fake(new Error("reset")).ctx, account, lease.leaseId)).toBe(
      false,
    );
  });
});

describe("usage", () => {
  const usage = (...answers: (Response | Error)[]) =>
    ubicloud.usage(fake(...answers).ctx, account, lease.leaseId);
  // The lease's ULID is from December 2024.
  const begin_time = "2024-12-01T00:00:00Z";
  const line = (resource_type: string, duration: number, resource_name = lease.leaseId) => ({
    resource_name,
    resource_type,
    duration,
  });

  it("reports the VM's billed minutes once it's gone, counting its cpu line only", async () => {
    const items = [
      line("VmVCpu", 7),
      line("VmStorage", 7),
      line("IPAddress", 7),
      line("VmVCpu", 90, "lse-another"),
    ];
    expect(await usage(gone(), json(200, { begin_time, items }))).toEqual({
      status: "final",
      as_of: "2026-12-29T00:01:00.000Z",
      lines: [{ item: "machine", quantity: "420", unit: "machine_second" }],
    });
  });

  it("used nothing when it was deleted before it came up", async () => {
    expect(await usage(gone(), json(200, { begin_time, items: [] }))).toMatchObject({
      status: "final",
      lines: [],
    });
  });

  it("can't say while the VM is there, or when its month's invoice is closed", async () => {
    expect(await usage(json(200, { state: "deleting" }))).toBeNull();
    const next = { begin_time: "2025-01-01T00:00:00Z", items: [line("VmVCpu", 1)] };
    expect(await usage(gone(), json(200, next))).toBeNull();
  });

  it("is null, never 0 seconds, when Ubicloud's answer has no count", async () => {
    expect(await usage(new Error("reset"))).toBeNull();
    expect(await usage(gone(), json(500, {}))).toBeNull();
    expect(await usage(gone(), json(200, { begin_time }))).toBeNull();
    expect(await usage(gone(), json(200, { items: [] }))).toBeNull();
    const items = [{ resource_name: lease.leaseId, resource_type: "VmVCpu" }];
    expect(await usage(gone(), json(200, { begin_time, items }))).toBeNull();
  });
});
