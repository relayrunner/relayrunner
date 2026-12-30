import type { AdapterAccount, AdapterContext, Lease } from "@relayrunner/provider-adapter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pcplace, {
  leaseStatus,
  PCPLACE_API,
  pcBody,
  RUN_COMMAND,
  sizeFor,
  startRefusal,
} from "./adapter.ts";

const account: AdapterAccount = { key: "pc_test", customer: "cus-abc" };

const lease: Lease = {
  leaseId: "lse-01jfy3c6m4a2b3c4d5e6f7g8h9",
  customer: "cus-abc",
  shape: { os: "linux", arch: "x64", cpus: 2, memoryGib: 4 },
  github: { repository: "acme/api", jitConfig: "jit-secret" },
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

const PC_URL = `${PCPLACE_API}/pcs/${lease.leaseId}`;

describe("sizeFor", () => {
  it("picks the smallest size with the cpus and the memory", () => {
    expect(sizeFor(lease.shape)).toBe("8gb");
    expect(sizeFor({ ...lease.shape, cpus: 3 })).toBe("16gb");
    expect(sizeFor({ ...lease.shape, memoryGib: 12 })).toBe("16gb");
  });

  it("is null for a machine PC Place doesn't have", () => {
    expect(sizeFor({ ...lease.shape, cpus: 8 })).toBeNull();
    expect(sizeFor({ ...lease.shape, memoryGib: 32 })).toBeNull();
    expect(sizeFor({ ...lease.shape, arch: "arm64" })).toBeNull();
    expect(sizeFor({ ...lease.shape, os: "macos" })).toBeNull();
  });
});

describe("pcBody", () => {
  it("names the PC after the lease and keeps the JIT config out of the command", () => {
    const body = pcBody(lease);
    expect(body).toEqual({
      name: lease.leaseId,
      size: "8gb",
      delete_after: 3900,
      labels: { lease: lease.leaseId, customer: "cus-abc" },
      start: { command: RUN_COMMAND, stdin: "jit-secret\n" },
    });
    expect(body?.name).toMatch(/^[a-z][a-z0-9-]{2,31}$/);
    expect(body?.start.command).not.toContain("jit-secret");
  });

  it("asks for at most the hour PC Place allows, and 5 minutes more", () => {
    expect(pcBody({ ...lease, maxRuntimeSeconds: 99_999 })?.delete_after).toBe(3900);
    expect(pcBody({ ...lease, maxRuntimeSeconds: 600 })?.delete_after).toBe(900);
  });
});

describe("start", () => {
  it("makes a PC with the lease id as the Idempotency-Key", async () => {
    const created = "2026-12-29T00:00:00+00:00";
    const { calls, ctx } = fake(json(202, { state: "creating", created, start: {} }));
    expect(await pcplace.start(ctx, account, lease)).toEqual({
      ok: true,
      providerRef: lease.leaseId,
      acceptedAt: created,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${PCPLACE_API}/pcs`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toMatchObject({
      authorization: "Bearer pc_test",
      "idempotency-key": lease.leaseId,
      prefer: "respond-async",
    });
  });

  it("says a repeated start's deleted PC is cancelled", async () => {
    const { ctx } = fake(json(200, { state: "deleted" }));
    expect(await pcplace.start(ctx, account, lease)).toMatchObject({
      ok: false,
      refusal: { code: "conflict", detailCode: "lease_cancelled", outcome: "failed" },
    });
  });

  it("refuses a shape without calling PC Place", async () => {
    const { calls, ctx } = fake();
    const shape = { ...lease.shape, cpus: 8 };
    expect(await pcplace.start(ctx, account, { ...lease, shape })).toMatchObject({
      ok: false,
      refusal: { code: "unsupported", detailCode: "size_unavailable" },
    });
    expect(calls).toHaveLength(0);
  });

  it("has no refusal when PC Place never answered, or not with a PC", async () => {
    const dropped = await pcplace.start(fake(new Error("reset")).ctx, account, lease);
    expect(dropped).toMatchObject({ ok: false, refusal: null });
    const { ctx } = fake(new Response("<html>", { status: 200 }));
    expect(await pcplace.start(ctx, account, lease)).toMatchObject({ ok: false, refusal: null });
  });

  it("never puts the key or the JIT config in a refusal's message", async () => {
    const { ctx } = fake(json(400, { code: "bad_request", error: "stdin: jit-secret" }));
    const text = JSON.stringify(await pcplace.start(ctx, account, lease));
    expect(text).toContain("bad_request");
    expect(text).not.toMatch(/jit-secret|pc_test/);
  });
});

// Until PC Place's `start` is live, its answer has none and the adapter sends the command itself.
describe("start without a start command", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  async function start(...answers: (Response | Error)[]) {
    const { calls, ctx } = fake(...answers);
    const result = pcplace.start({ ...ctx, now: Date.now }, account, lease);
    await vi.runAllTimersAsync();
    return { calls, result: await result };
  }
  const made = () => json(202, { state: "creating" });
  const running = () => json(200, { state: "running" });
  const ran = () => json(201, { id: "cmd_1", state: "running" });

  it("waits for the PC to run, then sends the command with the JIT config in stdin", async () => {
    const { calls, result } = await start(made(), made(), running(), ran());
    expect(result).toMatchObject({ ok: true, providerRef: lease.leaseId });
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      `POST ${PCPLACE_API}/pcs`,
      `GET ${PC_URL}`,
      `GET ${PC_URL}`,
      `POST ${PC_URL}/commands`,
    ]);
    const sent = calls[3]!.init;
    expect(JSON.parse(sent.body as string)).toEqual({
      command: RUN_COMMAND,
      stdin: "jit-secret\n",
    });
    expect(sent.headers).toMatchObject({ "idempotency-key": `${lease.leaseId}-run` });
  });

  it("sends it at once to a PC that already runs", async () => {
    const { calls, result } = await start(json(201, { state: "running" }), ran());
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("sends it again with the same key while the PC is busy or an answer is lost", async () => {
    const { calls, result } = await start(
      json(201, { state: "running" }),
      json(409, {}),
      new Error("reset"),
      ran(),
    );
    expect(result.ok).toBe(true);
    const keys = calls.slice(1).map((c) => new Headers(c.init.headers).get("idempotency-key"));
    expect(new Set(keys)).toEqual(new Set([`${lease.leaseId}-run`]));
  });

  it("refuses when the PC isn't ready in time, so RelayRunner deletes it", async () => {
    const { result } = await start(made(), ...Array.from({ length: 30 }, made));
    expect(result).toMatchObject({
      ok: false,
      refusal: { code: "timeout", detailCode: "start_timeout", outcome: "unknown" },
    });
  });

  it.each([
    [[json(200, { state: "failed" })], "machine_failed"],
    [[json(404, {})], "machine_failed"],
    [[running(), json(400, { error: "stdin: jit-secret" })], "command_refused"],
  ])("refuses a PC that can't run the command (%#)", async (answers, detailCode) => {
    const { result } = await start(made(), ...answers);
    expect(result).toMatchObject({ ok: false, refusal: { detailCode, outcome: "unknown" } });
    expect(JSON.stringify(result)).not.toContain("jit-secret");
  });
});

describe("startRefusal", () => {
  const of = (status: number, body: unknown = null, retryAfter: string | null = null) =>
    startRefusal({ status, body, retryAfter });

  it.each([
    [400, "invalid_request", "failed"],
    [401, "unauthenticated", "failed"],
    [402, "quota_exceeded", "failed"],
    [403, "forbidden", "failed"],
    [409, "conflict", "unknown"],
    [422, "invalid_request", "failed"],
    [429, "rate_limited", "failed"],
    [500, "provider_error", "unknown"],
    [503, "unavailable", "failed"],
  ] as const)("reads %i as %s", (status, code, outcome) => {
    expect(of(status)).toEqual({ code, detailCode: null, outcome, retryAfterSeconds: null });
  });

  it("takes the wait from the header, else retry_minutes", () => {
    expect(of(429, { code: "limit", retry_minutes: 2 })).toMatchObject({
      detailCode: "limit",
      retryAfterSeconds: 120,
    });
    expect(of(503, { retry_minutes: 2 }, "15").retryAfterSeconds).toBe(15);
  });
});

describe("status", () => {
  it.each([
    [{ state: "creating" }, "starting"],
    [{ state: "running" }, "starting"],
    [{ state: "running", start: { state: "running" } }, "running"],
    [{ state: "running", start: { state: "ended" } }, "ended"],
    [{ state: "running", start: { state: "failed" } }, "failed"],
    [{ state: "failed" }, "failed"],
    [{ state: "deleting", start: { state: "running" } }, "ended"],
  ] as const)("reads %j as %s", (pc, status) => {
    expect(leaseStatus(pc)).toBe(status);
  });

  it("tells a deleted PC from one never made by the ref", async () => {
    const { calls, ctx } = fake(json(404, {}), json(404, {}));
    expect(await pcplace.status(ctx, account, lease.leaseId, lease.leaseId)).toBe("ended");
    expect(await pcplace.status(ctx, account, lease.leaseId)).toBe("unknown");
    expect(calls[0]!.url).toBe(PC_URL);
  });

  it("throws when PC Place can't say", async () => {
    await expect(pcplace.status(fake(json(500, {})).ctx, account, lease.leaseId)).rejects.toThrow(
      "PC Place answered 500",
    );
  });
});

describe("cancel and release", () => {
  const cancel = (answer: Response | Error, ref?: string) =>
    pcplace.cancel(fake(answer).ctx, account, lease.leaseId, "not_needed", ref);
  const release = (answer: Response | Error) =>
    pcplace.release!(fake(answer).ctx, account, lease.leaseId);

  it("deletes the PC, also while it's still being made", async () => {
    const { calls, ctx } = fake(json(202, { state: "deleting" }));
    expect(await pcplace.release!(ctx, account, lease.leaseId)).toBe(true);
    expect(calls[0]).toMatchObject({ url: PC_URL, init: { method: "DELETE" } });
    expect(await cancel(json(200, { deleted: true }))).toBe("cancelled");
  });

  it("knows a PC it started is gone, and not one it never saw", async () => {
    expect(await cancel(json(404, {}), lease.leaseId)).toBe("cancelled");
    expect(await cancel(json(404, {}))).toBe("unknown");
    expect(await release(json(404, {}))).toBe(true);
  });

  it("has RelayRunner try again after an error", async () => {
    expect(await cancel(json(500, {}), lease.leaseId)).toBe(false);
    expect(await cancel(new Error("reset"))).toBe(false);
    expect(await release(json(503, {}))).toBe(false);
  });
});

describe("usage", () => {
  const usage = (answer: Response | Error) =>
    pcplace.usage(fake(answer).ctx, account, lease.leaseId);
  const started = "2027-01-05T14:03:11Z";
  const ended = "2027-01-05T14:10:03Z";
  const as_of = "2027-01-05T14:10:40Z";

  it("reports the billed seconds, final once PC Place says so", async () => {
    const line = { item: "machine", quantity: "412", unit: "machine_second", start: started };
    const read = { billed_seconds: 412, started, as_of };
    expect(await usage(json(200, { ...read, ended, final: true }))).toEqual({
      status: "final",
      as_of,
      lines: [{ ...line, end: ended }],
    });
    expect(await usage(json(200, { ...read, ended: null, final: false }))).toEqual({
      status: "accruing",
      as_of,
      lines: [{ ...line, end: null }],
    });
  });

  it("has no lines before the meter's first look", async () => {
    const none = { billed_seconds: 0, started: null, ended: null, final: false, as_of: null };
    expect(await usage(json(200, none))).toEqual({ status: "accruing", lines: [] });
  });

  it("is null, never 0 seconds, when PC Place has no count", async () => {
    expect(await usage(json(404, {}))).toBeNull();
    expect(await usage(json(409, {}))).toBeNull();
    expect(await usage(new Error("reset"))).toBeNull();
  });
});
