import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { exportJob, exportRun, handleTelemetryBatch, type TelemetryMessage } from "./export.ts";
import { otlpUrl } from "./otlp.ts";

const KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const queued: TelemetryMessage[] = [];
let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv({
    env: {
      PROVIDER_TOKEN_KEY: { get: async () => KEY },
      TELEMETRY_QUEUE: {
        send: async (body: TelemetryMessage) => {
          queued.push(body);
        },
      } as unknown as Env["TELEMETRY_QUEUE"],
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  queued.length = 0;
});

async function owner() {
  const { cookie } = await testing.signIn(env);
  return testing.createWorkspace(env, cookie, "Acme", `acme-${crypto.randomUUID().slice(0, 8)}`);
}

const save = (cookie: string, body: unknown) =>
  testing.call(env, "/telemetry", cookie, body, "PUT");

const settings = {
  endpoint: "https://api.honeycomb.io/",
  headers: [{ name: "x-honeycomb-team", value: "hc-key-abcd1234" }],
  serviceName: "",
  enabled: true,
};

type Sent = { url: string; headers: Headers; body: any };

function stubEndpoint(status = 200) {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(status === 200 ? "{}" : "nope", { status });
  });
  return sent;
}

function jobMessage(installationId: number): Extract<WebhookMessage, { event: "workflow_job" }> {
  return {
    deliveryId: "d",
    installationId,
    receivedAt: "2026-11-14T10:02:01Z",
    event: "workflow_job",
    action: "completed",
    repository: { id: 7, fullName: "acme/app" },
    job: {
      id: Math.floor(Math.random() * 1e9),
      runId: 90,
      runAttempt: 1,
      name: "build",
      workflowName: "CI",
      status: "completed",
      conclusion: "success",
      labels: ["ubuntu-latest"],
      headBranch: "main",
      headSha: "abc",
      runnerName: "GitHub Actions 3",
      runnerGroupName: "GitHub Actions",
      createdAt: "2026-11-14T10:00:00Z",
      startedAt: "2026-11-14T10:00:10Z",
      completedAt: "2026-11-14T10:02:00Z",
      steps: [],
    },
  } as Extract<WebhookMessage, { event: "workflow_job" }>;
}

function batchOf(messages: TelemetryMessage[]) {
  const acked: number[] = [];
  const retried: number[] = [];
  const batch = {
    queue: "relayrunner-telemetry",
    messages: messages.map((body, i) => ({
      body,
      attempts: 1,
      ack: () => acked.push(i),
      retry: () => retried.push(i),
    })),
  } as unknown as MessageBatch<TelemetryMessage>;
  return { batch, acked, retried };
}

describe("telemetry settings", () => {
  test("save, and header values never come back", async () => {
    const { cookie } = await owner();
    const empty = await testing.call(env, "/telemetry", cookie);
    expect(await empty.json()).toMatchObject({ configured: false, serviceName: "github-actions" });

    const saved = await save(cookie, settings);
    expect(saved.status).toBe(200);
    const view = await saved.json();
    expect(view).toMatchObject({
      configured: true,
      endpoint: "https://api.honeycomb.io",
      headers: [{ name: "x-honeycomb-team", hint: "1234" }],
      serviceName: "github-actions",
      enabled: true,
    });
    expect(JSON.stringify(view)).not.toContain("hc-key");

    // A header left blank keeps its saved value.
    const kept = await save(cookie, { ...settings, headers: [{ name: "x-honeycomb-team" }] });
    expect(((await kept.json()) as { headers: unknown }).headers).toEqual([
      { name: "x-honeycomb-team", hint: "1234" },
    ]);
    const missing = await save(cookie, { ...settings, headers: [{ name: "x-other" }] });
    expect(await missing.json()).toMatchObject({ error: { code: "TELEMETRY_HEADER_MISSING" } });
  });

  test("moving the endpoint to another host needs every header value again", async () => {
    const { cookie } = await owner();
    await save(cookie, settings);
    const moved = { ...settings, endpoint: "https://collector.example.test" };
    const blank = await save(cookie, { ...moved, headers: [{ name: "x-honeycomb-team" }] });
    expect(await blank.json()).toMatchObject({
      error: { code: "TELEMETRY_HEADER_MISSING" },
    });
    // Nothing changed, so the test button still sends the key only to the host it was entered for.
    const sent = stubEndpoint();
    await testing.call(env, "/telemetry/test", cookie, {});
    expect(sent.map((request) => new URL(request.url).host)).toEqual(["api.honeycomb.io"]);

    // Another path on the same host keeps it.
    const samePath = await save(cookie, {
      ...settings,
      endpoint: "https://api.honeycomb.io/otlp",
      headers: [{ name: "x-honeycomb-team" }],
    });
    expect(samePath.status).toBe(200);
  });

  test("headers for job logs are kept, moved and removed like the shared ones", async () => {
    const { cookie } = await owner();
    const logHeaders = [{ name: "x-dataset", value: "secret-logs-5678" }];
    const view = await (await save(cookie, { ...settings, logHeaders })).json();
    expect(view).toMatchObject({ logHeaders: [{ name: "x-dataset", hint: "5678" }] });
    expect(JSON.stringify(view)).not.toContain("secret-logs");

    // Left blank or left out, the saved value stays.
    for (const kept of [{ logHeaders: [{ name: "x-dataset" }] }, {}])
      expect(await (await save(cookie, { ...settings, ...kept })).json()).toMatchObject({
        logHeaders: [{ name: "x-dataset", hint: "5678" }],
      });

    // The shared header's saved value isn't one for logs.
    const unset = await save(cookie, { ...settings, logHeaders: [{ name: "x-honeycomb-team" }] });
    expect(await unset.json()).toMatchObject({
      error: {
        code: "TELEMETRY_HEADER_MISSING",
        message: "Enter a value for x-honeycomb-team for job logs.",
      },
    });

    // A new host needs the value again, whether or not the request names the header.
    const moved = { ...settings, endpoint: "https://collector.example.test" };
    for (const blank of [{ logHeaders: [{ name: "x-dataset" }] }, {}])
      expect(await (await save(cookie, { ...moved, ...blank })).json()).toMatchObject({
        error: { code: "TELEMETRY_HEADER_MISSING" },
      });

    const cleared = await save(cookie, { ...settings, logHeaders: [] });
    expect(await cleared.json()).toMatchObject({ logHeaders: [] });
  });

  test("only a header saved as not secret can be read back", async () => {
    const { cookie, workspace } = await owner();
    const dataset = { name: "x-dataset", value: "ci-traces", secret: false };
    const put = async (header: object, changes: object = {}) =>
      (await (await save(cookie, { ...settings, headers: [header], ...changes })).json()) as {
        headers?: unknown;
      };
    const readable = [{ name: "x-dataset", hint: "aces", value: "ci-traces" }];
    const hidden = [{ name: "x-dataset", hint: "aces" }];

    expect((await put(dataset)).headers).toEqual(readable);
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    expect(await (await testing.call(env, "/telemetry", member.cookie)).json()).toMatchObject({
      headers: readable,
    });
    // It still goes out, and a save that doesn't say keeps it readable.
    expect((await put({ name: "x-dataset" })).headers).toEqual(readable);
    const sent = stubEndpoint();
    await testing.call(env, "/telemetry/test", cookie, {});
    expect(sent[0]!.headers.get("x-dataset")).toBe("ci-traces");
    vi.unstubAllGlobals();

    // Made secret, it can't be revealed without its value, in either list.
    expect((await put({ name: "x-dataset", secret: true })).headers).toEqual(hidden);
    const refused = {
      error: {
        code: "TELEMETRY_HEADER_MISSING",
        message: "Enter the value for x-dataset again to stop keeping it secret.",
      },
    };
    expect(await put({ name: "x-dataset", secret: false })).toMatchObject(refused);
    await put({ name: "x-dataset" }, { logHeaders: [{ name: "x-logs", value: "secret-logs" }] });
    expect(
      await put({ name: "x-dataset" }, { logHeaders: [{ name: "x-logs", secret: false }] }),
    ).toMatchObject({ error: { code: "TELEMETRY_HEADER_MISSING" } });
    expect((await put({ name: "x-dataset" })).headers).toEqual(hidden);

    // A short secret has no hint, since four characters could be all of it.
    expect((await put({ name: "x-org", value: "1234" })).headers).toEqual([
      { name: "x-org", hint: "" },
    ]);

    // A value is secret unless the save says otherwise.
    expect((await put({ name: "x-dataset", value: "ci-traces" })).headers).toEqual(hidden);
    // Making the same value readable shows in Activity.
    const changes = async () => {
      const response = await testing.call(env, "/activity?filter=settings", cookie);
      const { items } = (await response.json()) as { items: { type: string }[] };
      return items.filter((item) => item.type === "settings.log_destination").length;
    };
    const before = await changes();
    expect((await put(dataset)).headers).toEqual(readable);
    expect(await changes()).toBe(before + 1);
    await put({ name: "x-dataset" });
    expect(await changes()).toBe(before + 1);
  });

  test("still works before the migration adds the log headers", async () => {
    const early = await testing.createTestEnv({
      env: { PROVIDER_TOKEN_KEY: env.PROVIDER_TOKEN_KEY },
    });
    const { cookie } = await testing.signIn(early);
    const { workspace } = await testing.createWorkspace(early, cookie, "Acme", "acme-early");
    await testing.call(early, "/telemetry", cookie, settings, "PUT");
    for (const column of ["log_headers", "log_header_hints"])
      await early.DB.prepare(`alter table telemetry_export drop column ${column}`).run();

    const view = await testing.call(early, "/telemetry", cookie);
    expect(await view.json()).toMatchObject({ configured: true, logHeaders: [] });
    const sent = stubEndpoint();
    const { batch, acked } = batchOf([{ workspaceId: workspace.id, resource: {}, spans: [] }]);
    await handleTelemetryBatch(batch, early);
    expect(sent[0]!.headers.get("x-honeycomb-team")).toBe("hc-key-abcd1234");
    expect(acked).toEqual([0]);
  });

  test("refuses endpoints it shouldn't call", async () => {
    const { cookie } = await owner();
    for (const endpoint of [
      "http://api.honeycomb.io",
      "https://10.0.0.1",
      "https://localhost:4318",
      "https://user:pass@example.com",
      "https://api.relayrunner.dev",
      "https://api.relayrunner.app",
      "https://relayrunner.dev",
    ]) {
      const response = await save(cookie, { ...settings, endpoint });
      expect(await response.json(), endpoint).toMatchObject({
        error: { code: "TELEMETRY_ENDPOINT_INVALID" },
      });
    }
  });

  test("members can look but not change it", async () => {
    const { workspace } = await owner();
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await testing.call(env, "/telemetry", member.cookie)).status).toBe(200);
    expect((await save(member.cookie, settings)).status).toBe(403);
  });

  test("the test button sends a trace with the saved headers", async () => {
    const { cookie } = await owner();
    await save(cookie, settings);
    const sent = stubEndpoint();
    const response = await testing.call(env, "/telemetry/test", cookie, {});
    expect(await response.json()).toMatchObject({ sent: { ok: true } });
    expect(sent[0]!.url).toBe("https://api.honeycomb.io/v1/traces");
    expect(sent[0]!.headers.get("x-honeycomb-team")).toBe("hc-key-abcd1234");
    expect(sent[0]!.body.resourceSpans[0].scopeSpans[0].spans).toHaveLength(2);
  });
});

const runMessage = (installationId: number) =>
  ({
    deliveryId: "d",
    installationId,
    receivedAt: "2026-11-14T10:03:00Z",
    event: "workflow_run",
    action: "completed",
    repository: { id: 7, fullName: "acme/app" },
    run: {
      id: 90,
      runAttempt: 1,
      workflowName: "CI",
      displayTitle: "Fix",
      event: "push",
      actorLogin: "octo",
      startedBy: null,
      triggeredBy: null,
      headBranch: "main",
      headSha: "abc",
      pullRequestNumber: null,
      headCommitMessage: null,
      status: "completed",
      conclusion: "success",
      htmlUrl: null,
      runStartedAt: "2026-11-14T10:00:00Z",
      updatedAt: "2026-11-14T10:03:00Z",
    },
  }) as Extract<WebhookMessage, { event: "workflow_run" }>;

describe("exporting", () => {
  test("queues a finished job only for workspaces with an export on", async () => {
    const { cookie, workspace } = await owner();
    const db = createDb(env.DB);
    await exportJob(env, db, jobMessage(workspace.installationId));
    expect(queued).toHaveLength(0);

    await save(cookie, settings);
    await exportJob(env, db, jobMessage(workspace.installationId));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      workspaceId: workspace.id,
      resource: { "vcs.repository.name": "acme/app" },
    });
    expect(queued[0]!.spans.map((s) => s.name)).toEqual(["build", "Waiting for a runner"]);
    expect(queued[0]!.spans[0]!.attributes["relayrunner.provider"]).toBe("github");

    // A job still running isn't exported yet.
    const running = jobMessage(workspace.installationId);
    running.job.status = "in_progress";
    await exportJob(env, db, running);
    expect(queued).toHaveLength(1);
  });

  test("queues a finished run's root span", async () => {
    const { cookie, workspace } = await owner();
    await save(cookie, settings);
    await exportRun(env, createDb(env.DB), runMessage(workspace.installationId));
    expect(queued[0]!.spans[0]).toMatchObject({
      name: "RUN CI",
      attributes: { "relayrunner.routed": false, "relayrunner.retry": false },
    });
  });

  test("a run sent to a skipped provider says it was a last resort", async () => {
    const { cookie, workspace } = await owner();
    await save(cookie, settings);
    const db = createDb(env.DB);
    await db.insert(schema.routeDecision).values({
      workspaceId: workspace.id,
      repositoryId: 7,
      runId: 90,
      runAttempt: 1,
      step: "depot",
      runner: "depot-ubuntu-24.04",
      skipped: [
        { key: "depot", reason: "provider_unhealthy", lastResort: true },
        { key: "github", reason: "minutes_limit" },
      ],
      notInOrder: [],
      machine: [],
      github: [],
    });
    await exportRun(env, db, runMessage(workspace.installationId));
    expect(queued[0]!.spans[0]!.attributes).toMatchObject({
      "relayrunner.route.provider": "depot",
      "relayrunner.route.last_resort": "provider_unhealthy",
      "relayrunner.route.skipped": ["github: minutes_limit"],
    });
  });

  test("sends one request per workspace and acks it", async () => {
    const { cookie, workspace } = await owner();
    await save(cookie, settings);
    const sent = stubEndpoint();
    const message = (name: string): TelemetryMessage => ({
      workspaceId: workspace.id,
      resource: { "vcs.repository.name": "acme/app" },
      spans: [
        {
          traceId: "0".repeat(32),
          spanId: "1".repeat(16),
          name,
          kind: "internal",
          start: 1,
          end: 2,
          attributes: {},
        },
      ],
    });
    const { batch, acked, retried } = batchOf([message("a"), message("b")]);
    await handleTelemetryBatch(batch, env);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.resourceSpans).toHaveLength(2);
    expect(sent[0]!.body.resourceSpans[0].resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: "github-actions" },
    });
    expect(acked).toEqual([0, 1]);
    expect(retried).toEqual([]);
  });

  test("retries a 503, drops a 401, and pauses after days of failures", async () => {
    const { cookie, workspace } = await owner();
    await save(cookie, settings);
    const message: TelemetryMessage = { workspaceId: workspace.id, resource: {}, spans: [] };
    const db = createDb(env.DB);
    const row = async () =>
      (
        await db
          .select()
          .from(schema.telemetryExport)
          .where(eq(schema.telemetryExport.workspaceId, workspace.id))
      )[0]!;

    stubEndpoint(503);
    let result = batchOf([message]);
    await handleTelemetryBatch(result.batch, env);
    expect(result.retried).toEqual([0]);
    expect((await row()).error).toContain("503");

    stubEndpoint(401);
    result = batchOf([message]);
    await handleTelemetryBatch(result.batch, env);
    expect(result.acked).toEqual([0]);
    expect((await row()).enabled).toBe(true);

    // Failures days apart, with nothing tried between, start over rather than add up.
    await db
      .update(schema.telemetryExport)
      .set({
        failingSince: new Date(Date.now() - 4 * 86_400_000),
        failedAt: new Date(Date.now() - 2 * 86_400_000),
      })
      .where(eq(schema.telemetryExport.workspaceId, workspace.id));
    await handleTelemetryBatch(batchOf([message]).batch, env);
    expect(await row()).toMatchObject({ pausedAt: null });
    expect((await row()).failingSince!.getTime()).toBeGreaterThan(Date.now() - 60_000);

    await db
      .update(schema.telemetryExport)
      .set({ failingSince: new Date(Date.now() - 4 * 86_400_000) })
      .where(eq(schema.telemetryExport.workspaceId, workspace.id));
    await handleTelemetryBatch(batchOf([message]).batch, env);
    expect(await row()).toMatchObject({ enabled: true, pausedAt: expect.any(Date) });

    // Once paused, queued spans are dropped without a request.
    const sent = stubEndpoint();
    result = batchOf([message]);
    await handleTelemetryBatch(result.batch, env);
    expect(sent).toHaveLength(0);
    expect(result.acked).toEqual([0]);
  });

  test("each signal goes to its own /v1 path once", () => {
    expect(otlpUrl("https://api.honeycomb.io", "traces")).toBe(
      "https://api.honeycomb.io/v1/traces",
    );
    expect(otlpUrl("https://x.grafana.net/otlp/", "logs")).toBe(
      "https://x.grafana.net/otlp/v1/logs",
    );
    expect(otlpUrl("https://api.axiom.co/v1/traces", "traces")).toBe(
      "https://api.axiom.co/v1/traces",
    );
    expect(otlpUrl("https://api.axiom.co/v1/traces", "logs")).toBe("https://api.axiom.co/v1/logs");
  });
});
