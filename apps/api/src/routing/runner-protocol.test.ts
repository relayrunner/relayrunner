import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import { createTestEnv } from "../testing.ts";
import { overloadedD1 } from "../testing-d1.ts";
import {
  CompletionError,
  decodeJitConfig,
  latestRunnerVersion,
  RUNNER_RELEASES_SYNC,
  RUNNER_VERSION_TTL_MS,
  SYNC_STALLED_MS,
  resetRunnerVersionCache,
  RunnerClient,
  waitForJob,
} from "./runner-protocol.ts";
import type { ClaimedJob, JitConfig, JobRequest } from "./runner-protocol.ts";
import { testJitConfig } from "./testing-jit.ts";

const broker = "https://broker.test/runner";
const tokenUrl = "https://auth.test/token";
const service = "https://run.test/service";

let jit: JitConfig;
let publicKey: CryptoKey;

beforeAll(async () => {
  const config = await testJitConfig(broker, tokenUrl);
  publicKey = config.publicKey;
  jit = decodeJitConfig(config.encoded);
});

afterEach(() => vi.unstubAllGlobals());

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function stubFetch(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const call = {
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: String(init.body ?? ""),
    };
    calls.push(call);
    if (url === tokenUrl) return Response.json({ access_token: "runner-token", expires_in: 3600 });
    return respond(call);
  });
  return calls;
}

async function openedClient(respond: (call: Call) => Response) {
  const calls = stubFetch((call) =>
    call.url === `${broker}/session` ? Response.json({ sessionId: "session-1" }) : respond(call),
  );
  const client = new RunnerClient(jit, "2.338.2");
  await client.openSession();
  return { client, calls };
}

test("decodeJitConfig reads the runner files", () => {
  expect(jit.runner.AgentName).toBe("pick-1");
  expect(jit.credentials.Data.ClientId).toBe("client");
});

test("signs a PS256 client assertion for the token request", async () => {
  const { calls } = await openedClient(() => new Response(null));
  const assertion = new URLSearchParams(calls[0].body).get("client_assertion")!;
  const [header, payload, signature] = assertion.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  expect(JSON.parse(Buffer.from(header, "base64url").toString()).alg).toBe("PS256");
  expect(claims).toMatchObject({ iss: "client", sub: "client", aud: tokenUrl });
  await expect(
    crypto.subtle.verify(
      { name: "RSA-PSS", saltLength: 32 },
      publicKey,
      Buffer.from(signature, "base64url"),
      new TextEncoder().encode(`${header}.${payload}`),
    ),
  ).resolves.toBe(true);
});

test("opens a session as the registered runner", async () => {
  const { calls } = await openedClient(() => new Response(null));
  expect(JSON.parse(calls[1].body).agent).toMatchObject({
    id: 12,
    name: "pick-1",
    version: "2.338.2",
  });
  expect(calls[1].headers.authorization).toBe("Bearer runner-token");
});

describe("poll", () => {
  const request: JobRequest = { runner_request_id: "request-1", run_service_url: service };

  test("returns a job request", async () => {
    const { client, calls } = await openedClient(() =>
      Response.json({ messageType: "RunnerJobRequest", body: JSON.stringify(request) }),
    );
    await expect(client.poll()).resolves.toEqual(request);
    expect(new URL(calls.at(-1)!.url).searchParams.get("runnerVersion")).toBe("2.338.2");
  });

  test("returns null for an empty poll or another message type", async () => {
    const { client } = await openedClient((call) =>
      call.url.includes("sessionId") ? new Response(null, { status: 202 }) : new Response(null),
    );
    await expect(client.poll()).resolves.toBeNull();
    const other = await openedClient(() =>
      Response.json({ messageType: "RunnerRefresh", body: "{}" }),
    );
    await expect(other.client.poll()).resolves.toBeNull();
  });

  test("rejects encrypted messages", async () => {
    const { client } = await openedClient(() =>
      Response.json({ messageType: "RunnerJobRequest", body: "x", iv: "y" }),
    );
    await expect(client.poll()).rejects.toThrow("Encrypted job messages");
  });

  test("surfaces the version gate", async () => {
    const { client } = await openedClient(
      () => new Response("Runner version is deprecated", { status: 403 }),
    );
    await expect(client.poll()).rejects.toThrow("status 403");
  });
});

describe("claim and complete", () => {
  const job = {
    jobId: "job-1",
    jobDisplayName: "pick",
    billingOwnerId: "owner",
    plan: { planId: "plan-1" },
    resources: {
      endpoints: [
        {
          name: "SystemVssConnection",
          url: `${service}/job`,
          authorization: { parameters: { AccessToken: "job-token" } },
        },
      ],
    },
  };
  const request: JobRequest = {
    runner_request_id: "request-1",
    run_service_url: service,
    billing_owner_id: "owner",
  };

  test("acknowledges and acquires a job", async () => {
    const { client, calls } = await openedClient((call) =>
      call.url.endsWith("/acquirejob") ? Response.json(job) : new Response(null),
    );
    const claimed = await client.claim(request);
    expect(claimed).toMatchObject({ token: "job-token", serviceUrl: `${service}/job` });
    expect(calls.map((call) => new URL(call.url).pathname).slice(-2)).toEqual([
      "/runner/acknowledge",
      "/service/acquirejob",
    ]);
    expect(JSON.parse(calls.at(-1)!.body)).toMatchObject({ jobMessageId: "request-1" });
  });

  test("reads the job's GITHUB_TOKEN from its variables", async () => {
    const withToken = { ...job, variables: { "system.github.token": { value: "ghs_job" } } };
    const { client } = await openedClient((call) =>
      call.url.endsWith("/acquirejob") ? Response.json(withToken) : new Response(null),
    );
    expect((await client.claim(request)).githubToken).toBe("ghs_job");
  });

  test("skips acknowledgement when GitHub does not ask for it", async () => {
    const { client, calls } = await openedClient(() => Response.json(job));
    await client.claim({ ...request, should_acknowledge: false });
    expect(calls.some((call) => call.url.includes("/acknowledge"))).toBe(false);
  });

  test("reports the output with the job token", async () => {
    const { client, calls } = await openedClient((call) =>
      call.url.endsWith("/acquirejob") ? Response.json(job) : new Response(null, { status: 204 }),
    );
    await client.complete(await client.claim(request), "succeeded", {
      outputs: { runner: '"ubuntu-24.04"' },
    });
    const completed = calls.at(-1)!;
    expect(completed.url).toBe(`${service}/job/completejob`);
    expect(completed.headers.authorization).toBe("Bearer job-token");
    expect(JSON.parse(completed.body)).toMatchObject({
      planId: "plan-1",
      jobId: "job-1",
      conclusion: "succeeded",
      outputs: { runner: { value: '"ubuntu-24.04"', isSecret: false } },
    });
  });

  test("fails the job with the reason as a failure annotation", async () => {
    const { client, calls } = await openedClient((call) =>
      call.url.endsWith("/acquirejob") ? Response.json(job) : new Response(null, { status: 204 }),
    );
    await client.complete(await client.claim(request), "failed", { error: "No runner available." });
    const body = JSON.parse(calls.at(-1)!.body);
    expect(body).toMatchObject({
      conclusion: "failed",
      outputs: {},
      annotations: [{ level: "FAILURE", message: "No runner available." }],
    });
  });

  test("still fails the job when GitHub turns the annotation down", async () => {
    const { client, calls } = await openedClient((call) => {
      if (call.url.endsWith("/acquirejob")) return Response.json(job);
      if (call.url.endsWith("/completejob") && call.body.includes("annotations"))
        return new Response("bad annotation", { status: 400 });
      return new Response(null, { status: 204 });
    });
    await client.complete(await client.claim(request), "failed", { error: "No runner available." });
    const completions = calls.filter((call) => call.url.endsWith("/completejob"));
    expect(completions).toHaveLength(2);
    expect(JSON.parse(completions[1].body)).toMatchObject({ conclusion: "failed" });
    expect(JSON.parse(completions[1].body)).not.toHaveProperty("annotations");
  });
});

describe("complete with annotations", () => {
  const job = {
    message: { jobId: "job-1", jobDisplayName: "lint", plan: { planId: "plan-1" } },
    token: "job-token",
    serviceUrl: `${service}/job`,
    claimedAt: Date.now(),
  } as ClaimedJob;
  const problem = { level: "WARNING", message: "unused", path: "a.ts", startLine: 3 } as const;

  test("sends them after the error", async () => {
    const { client, calls } = await openedClient(() => new Response(null, { status: 204 }));
    await client.complete(job, "failed", { error: "Lint failed.", annotations: [problem] });
    expect(JSON.parse(calls.at(-1)!.body).annotations).toEqual([
      { level: "FAILURE", message: "Lint failed.", isInfrastructureIssue: false },
      problem,
    ]);
  });

  test("falls back to only the error, then to none", async () => {
    const { client, calls } = await openedClient((call) =>
      call.url.endsWith("/completejob") && call.body.includes("annotations")
        ? new Response("bad annotation", { status: 400 })
        : new Response(null, { status: 204 }),
    );
    await client.complete(job, "failed", { error: "Lint failed.", annotations: [problem] });
    const sent = calls
      .filter((call) => call.url.endsWith("/completejob"))
      .map((call) => JSON.parse(call.body).annotations?.length ?? 0);
    expect(sent).toEqual([2, 1, 0]);
  });
});

describe("complete when GitHub doesn't take it at once", () => {
  const output = { outputs: { runner: "ubuntu-latest" } };
  const problem = { level: "WARNING", message: "unused", path: "a.ts", startLine: 3 } as const;
  const no = (status: number, headers?: Record<string, string>) =>
    new Response("no", { status, headers });
  const ok = () => new Response(null, { status: 204 });

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Completes a job just claimed. `respond` answers the nth completion (from 0).
  async function complete(
    respond: (n: number) => Response | Promise<Response>,
    options: Parameters<RunnerClient["complete"]>[2] = output,
  ) {
    const startedAt = Date.now();
    const sent: { body: string; at: number }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push({ body: String(init.body), at: Date.now() - startedAt });
      return Promise.race([
        respond(sent.length - 1),
        new Promise<never>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
        ),
      ]);
    });
    const job = {
      message: { jobId: "job-1", jobDisplayName: "relay", plan: { planId: "plan-1" } },
      token: "job-token",
      serviceUrl: `${service}/job`,
      claimedAt: startedAt,
    } as ClaimedJob;
    const done = new RunnerClient(jit, "2.338.2").complete(
      job,
      options.error ? "failed" : "succeeded",
      options,
    );
    const result = done.then(
      () => null,
      (error: CompletionError) => error,
    );
    await vi.runAllTimersAsync();
    return { error: await result, sent };
  }

  test.each([
    ["a 503", () => no(503)],
    ["a rate limit", () => no(429)],
    ["a dropped connection", () => Promise.reject(new TypeError("Network connection lost."))],
    ["no response", () => new Promise<Response>(() => {})],
  ])("sends the same request again after %s", async (_, fail) => {
    const { error, sent } = await complete((n) => (n === 0 ? fail() : ok()));
    expect(error).toBeNull();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toBe(sent[0]!.body);
  });

  test("waits as long as a rate limit asks", async () => {
    const { error, sent } = await complete((n) =>
      n === 0 ? no(403, { "retry-after": "60" }) : ok(),
    );
    expect(error).toBeNull();
    expect(sent.map(({ at }) => at)).toEqual([0, 60_000]);
  });

  test("gives up at once on a rate limit that outlasts the claim", async () => {
    const { error, sent } = await complete(() => no(429, { "retry-after": "3600" }));
    expect(sent).toHaveLength(1);
    expect(error).toMatchObject({ maybeCompleted: false, jobGone: false });
  });

  test("gives up at once when GitHub refuses it", async () => {
    const { error, sent } = await complete(() => no(400));
    expect(sent).toHaveLength(1);
    expect(error).toBeInstanceOf(CompletionError);
    expect(error).toMatchObject({ maybeCompleted: false, jobGone: false });
  });

  test("says the job may have completed when a refusal follows a lost response", async () => {
    const { error, sent } = await complete((n) =>
      n === 0 ? new Promise<Response>(() => {}) : no(404),
    );
    expect(sent).toHaveLength(2);
    expect(error).toMatchObject({ maybeCompleted: true, jobGone: true });
  });

  test("stops before GitHub ends the claim", async () => {
    const { error, sent } = await complete(() => no(503));
    expect(error).toMatchObject({ maybeCompleted: true });
    expect(new Set(sent.map(({ body }) => body)).size).toBe(1);
    expect(sent.at(-1)!.at).toBeGreaterThan(8 * 60_000);
    expect(sent.at(-1)!.at).toBeLessThan(9 * 60_000);
  });

  const failed = { error: "Lint failed.", annotations: [problem] };
  const annotationsIn = ({ body }: { body: string }) => JSON.parse(body).annotations?.length ?? 0;

  test("keeps the annotations through a short outage", async () => {
    const { error, sent } = await complete((n) => (n < 2 ? no(503) : ok()), failed);
    expect(error).toBeNull();
    expect(sent.map(annotationsIn)).toEqual([2, 2, 2]);
  });

  test("sends fewer annotations when GitHub keeps failing on them", async () => {
    const { error, sent } = await complete((n) => (n < 8 ? no(500) : ok()), failed);
    expect(error).toBeNull();
    expect(sent.map(annotationsIn)).toEqual([2, 2, 2, 2, 1, 1, 1, 1, 0]);
  });
});

test("closeSession deletes the session once", async () => {
  const { client, calls } = await openedClient(() => new Response(null, { status: 204 }));
  await client.closeSession();
  await client.closeSession();
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
});

describe("latestRunnerVersion", () => {
  const redirect = (version: string) => async () =>
    new Response(null, {
      status: 302,
      headers: { location: `https://github.com/actions/runner/releases/tag/v${version}` },
    });
  afterEach(() => resetRunnerVersionCache());

  test("reads the release redirect", async () => {
    vi.stubGlobal("fetch", redirect("2.338.2"));
    await expect(latestRunnerVersion()).resolves.toBe("2.338.2");
  });

  test("fails when GitHub fails and no version is known", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 429 }));
    await expect(latestRunnerVersion()).rejects.toThrow("Status 429");
  });

  test("reuses the version for an hour, then looks again", async () => {
    const fetcher = vi.fn(redirect("2.338.2"));
    vi.stubGlobal("fetch", fetcher);
    await latestRunnerVersion({ now: 0 });
    await expect(latestRunnerVersion({ now: RUNNER_VERSION_TTL_MS - 1 })).resolves.toBe("2.338.2");
    expect(fetcher).toHaveBeenCalledTimes(1);
    vi.stubGlobal("fetch", redirect("2.339.0"));
    await expect(latestRunnerVersion({ now: RUNNER_VERSION_TTL_MS })).resolves.toBe("2.339.0");
  });

  test("falls back to the last known version when GitHub fails", async () => {
    vi.stubGlobal("fetch", redirect("2.338.2"));
    await latestRunnerVersion({ now: 0 });
    vi.stubGlobal("fetch", async () => new Response("bad gateway", { status: 520 }));
    await expect(latestRunnerVersion({ now: 2 * RUNNER_VERSION_TTL_MS })).resolves.toBe("2.338.2");
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("network error");
    });
    await expect(latestRunnerVersion({ now: 3 * RUNNER_VERSION_TTL_MS })).resolves.toBe("2.338.2");
  });

  test("gives up when the lookup passes its timeout and uses the last known version", async () => {
    vi.stubGlobal("fetch", redirect("2.338.2"));
    await latestRunnerVersion({ now: 0 });
    // The real timeout, shortened so the test doesn't wait the whole five seconds.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(5));
    try {
      vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
        const signal = init?.signal;
        if (!signal) throw new Error("the lookup must bound itself with a signal");
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("The operation timed out.", "TimeoutError")),
          );
        });
      });
      await expect(latestRunnerVersion({ now: 2 * RUNNER_VERSION_TTL_MS })).resolves.toBe(
        "2.338.2",
      );
      expect(timeout).toHaveBeenCalledWith(5_000);
    } finally {
      timeout.mockRestore();
    }
  });

  test("reads the newest saved release without asking github.com", async () => {
    const db = createDb((await createTestEnv()).DB);
    await db.insert(schema.runnerRelease).values([
      { version: "2.338.0", publishedAt: new Date("2026-10-30T00:00:00Z") },
      { version: "2.338.2", publishedAt: new Date("2026-11-19T00:00:00Z") },
    ]);
    const fetcher = vi.fn(redirect("2.339.0"));
    vi.stubGlobal("fetch", fetcher);
    await expect(latestRunnerVersion({ db, now: 0 })).resolves.toBe("2.338.2");
    // The cron saves a newer release: this isolate keeps its copy for the hour, then reads again.
    await db
      .insert(schema.runnerRelease)
      .values({ version: "2.339.0", publishedAt: new Date("2026-12-10T00:00:00Z") });
    await expect(latestRunnerVersion({ db, now: RUNNER_VERSION_TTL_MS - 1 })).resolves.toBe(
      "2.338.2",
    );
    await expect(latestRunnerVersion({ db, now: RUNNER_VERSION_TTL_MS })).resolves.toBe("2.339.0");
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("uses the highest saved release, not the one published last", async () => {
    const db = createDb((await createTestEnv()).DB);
    await db.insert(schema.runnerRelease).values([
      { version: "2.339.0", publishedAt: new Date("2026-12-01T00:00:00Z") },
      { version: "2.338.3", publishedAt: new Date("2026-12-10T00:00:00Z") },
      { version: "2.99.0", publishedAt: new Date("2024-01-01T00:00:00Z") },
    ]);
    await expect(latestRunnerVersion({ db })).resolves.toBe("2.339.0");
  });

  test("asks github.com too once the hourly sync has failed for a day", async () => {
    const db = createDb((await createTestEnv()).DB);
    const now = Date.parse("2026-12-26T00:00:00Z");
    await db
      .insert(schema.runnerRelease)
      .values({ version: "2.338.2", publishedAt: new Date("2026-11-19T00:00:00Z") });
    const failingSince = (firstFailedAt: number, clearedAt: Date | null = null) =>
      db
        .insert(schema.healthIssue)
        .values({
          key: `cron:${RUNNER_RELEASES_SYNC}`,
          kind: "cron",
          error: "Could not list actions/runner releases. Status 403.",
          failures: 30,
          firstFailedAt: new Date(firstFailedAt),
          clearedAt,
        })
        .onConflictDoUpdate({
          target: schema.healthIssue.key,
          set: { firstFailedAt: new Date(firstFailedAt), clearedAt },
        });
    const fetcher = vi.fn(redirect("2.339.0"));
    vi.stubGlobal("fetch", fetcher);

    // Failing for an hour, or failed for days and since fixed: the saved releases are trusted.
    await failingSince(now - 60 * 60 * 1000);
    await expect(latestRunnerVersion({ db, now })).resolves.toBe("2.338.2");
    resetRunnerVersionCache();
    await failingSince(now - 3 * SYNC_STALLED_MS, new Date(now));
    await expect(latestRunnerVersion({ db, now })).resolves.toBe("2.338.2");
    expect(fetcher).not.toHaveBeenCalled();

    resetRunnerVersionCache();
    await failingSince(now - SYNC_STALLED_MS - 1);
    await expect(latestRunnerVersion({ db, now })).resolves.toBe("2.339.0");
    // github.com is down as well: the saved release, kept so the next pick doesn't wait again.
    resetRunnerVersionCache();
    const down = vi.fn(async () => new Response(null, { status: 504 }));
    vi.stubGlobal("fetch", down);
    await expect(latestRunnerVersion({ db, now })).resolves.toBe("2.338.2");
    await expect(latestRunnerVersion({ db, now: now + 60_000 })).resolves.toBe("2.338.2");
    expect(down).toHaveBeenCalledTimes(1);
  });

  test("asks github.com when D1 has no release yet", async () => {
    const db = createDb((await createTestEnv()).DB);
    const fetcher = vi.fn(redirect("2.338.2"));
    vi.stubGlobal("fetch", fetcher);
    await expect(latestRunnerVersion({ db, now: 0 })).resolves.toBe("2.338.2");
    // Kept for the hour: the next pick reads neither D1 nor github.com.
    await expect(latestRunnerVersion({ db, now: 60_000 })).resolves.toBe("2.338.2");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("asks github.com when D1 can't be read", async () => {
    const unreadable = createDb(overloadedD1((await createTestEnv()).DB, () => Infinity));
    vi.stubGlobal("fetch", redirect("2.338.2"));
    await expect(latestRunnerVersion({ db: unreadable })).resolves.toBe("2.338.2");
  });

  test("still fails when GitHub fails and D1 has no release", async () => {
    const db = createDb((await createTestEnv()).DB);
    vi.stubGlobal("fetch", async () => new Response(null, { status: 504 }));
    await expect(latestRunnerVersion({ db })).rejects.toThrow("Status 504");
  });
});

describe("waitForJob", () => {
  afterEach(() => vi.useRealTimers());

  test("leaves no poll timer running once a job arrives", async () => {
    // A timer left running keeps the pick runner's Durable Object awake, and billed, until it fires.
    // AbortSignal.timeout's timer can't be cancelled, so it mustn't be used for the poll.
    vi.useFakeTimers();
    const uncancellable = vi.spyOn(AbortSignal, "timeout");
    const request = { runner_request_id: "r1" } as JobRequest;
    const job = await waitForJob({ poll: async () => request }, 60_000);
    expect(job).toBe(request);
    expect(vi.getTimerCount()).toBe(0);
    expect(uncancellable).not.toHaveBeenCalled();
    uncancellable.mockRestore();
  });

  test("polls again after a poll times out, and gives up at the deadline", async () => {
    let polls = 0;
    const poll = (signal?: AbortSignal) =>
      new Promise<null>((_, reject) => {
        polls++;
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    vi.useFakeTimers();
    const job = waitForJob({ poll }, 25, 10);
    await vi.advanceTimersByTimeAsync(30);
    expect(await job).toBeNull();
    expect(polls).toBe(3);
  });
});
