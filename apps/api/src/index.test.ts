import { beforeAll, describe, expect, test, vi } from "vitest";
import { WEBHOOK_DLQ, WEBHOOK_QUEUE } from "@relayrunner/github-webhooks";
import { createDb } from "./db/index.ts";
import type { Env } from "./env.ts";
import worker from "./index.ts";
import * as testing from "./testing.ts";

let env: Env;
beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function deliver(queue: string, body: unknown) {
  const ack = vi.fn();
  const batch = { queue, messages: [{ id: "m", body, attempts: 1, ack, retry: vi.fn() }] };
  await worker.queue(batch as unknown as Parameters<typeof worker.queue>[0], env);
  return ack;
}

test.each(["relayrunner-installation-tasks", "relayrunner-staging-installation-tasks"])(
  "runs an installation task from %s",
  async (queue) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { cookie } = await testing.signIn(env);
    const slug = `queue-${crypto.randomUUID().slice(0, 8)}`;
    const { workspace } = await testing.createWorkspace(env, cookie, slug, slug);
    const send = vi.fn();
    env.INSTALLATION_TASKS = { send } as unknown as Env["INSTALLATION_TASKS"];
    const ack = await deliver(queue, {
      kind: "job-rollup",
      installationId: workspace.installationId,
    });
    expect(ack).toHaveBeenCalledOnce();
    const state = await createDb(env.DB).query.jobRollupState.findFirst({
      where: (t, { eq }) => eq(t.installationId, workspace.installationId),
    });
    expect(state).toBeDefined();
    // A new rollup starts at the oldest day, so it asks for its next one.
    expect(send).toHaveBeenCalledOnce();
  },
);

test.each([WEBHOOK_DLQ, "relayrunner-staging-github-webhooks-dlq"])(
  "archives a dead letter from %s",
  async (queue) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const deliveryId = crypto.randomUUID();
    await deliver(queue, { deliveryId, event: "repository", action: "renamed" });
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "/");
    expect(await env.DEAD_LETTERS.get(`${day}/${deliveryId}.json`)).not.toBeNull();
  },
);

describe("webhooks", () => {
  // As Cloudflare does over the SELF binding, without the move to another region.
  const ctx = {} as ExecutionContext;
  type FetchRequest = Parameters<typeof worker.fetch>[0];
  const self = (answer?: (request: Request) => Response) => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const request = new Request(url, init);
      return answer?.(request) ?? worker.fetch(request as FetchRequest, env, ctx);
    });
    return { fetch, binding: { fetch } as unknown as Fetcher };
  };

  const lines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map(([line]) => JSON.parse(String(line)));

  // One webhook that's processed and one that fails, on its third try.
  async function deliverTwo(SELF?: Fetcher) {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const message = (body: object, attempts: number) => ({
      body,
      attempts,
      ack: vi.fn(),
      retry: vi.fn(),
    });
    const good = message({ event: "repository", action: "renamed", deliveryId: "good" }, 1);
    const bad = message({ event: "workflow_job", action: "queued", deliveryId: "bad" }, 3);
    const batch = { queue: WEBHOOK_QUEUE, messages: [good, bad] };
    await worker.queue(batch as unknown as Parameters<typeof worker.queue>[0], { ...env, SELF });
    const logged = { info: lines(info), warn: lines(warn) };
    info.mockRestore();
    warn.mockRestore();
    expect(good.ack).toHaveBeenCalledOnce();
    expect(good.retry).not.toHaveBeenCalled();
    expect(bad.ack).not.toHaveBeenCalled();
    expect(bad.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 120 });
    // Each was processed once.
    expect(logged.info.filter((line) => line.event === "webhook.processed")).toHaveLength(1);
    expect(logged.warn.filter((line) => line.event === "webhook.processed")).toHaveLength(1);
    return logged;
  }

  test("are processed by a request to the Worker itself, and settled by its answer", async () => {
    const { fetch, binding } = self();
    const { warn } = await deliverTwo(binding);
    expect(fetch).toHaveBeenCalledOnce();
    expect(warn.map((line) => line.event)).not.toContain("webhook.handoff_failed");
  });

  test("are processed where they are without the binding", async () => {
    await deliverTwo();
  });

  test.each([
    ["is refused", () => new Response("Not found", { status: 404 })],
    ["answers for too few", () => Response.json([null])],
    [
      "throws",
      () => {
        throw new Error("Network connection lost.");
      },
    ],
  ])("are processed where they are when the request %s", async (_, answer) => {
    const { warn } = await deliverTwo(self(answer).binding);
    expect(warn.map((line) => line.event)).toContain("webhook.handoff_failed");
  });

  test("are retried when the request gets no answer in time", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetch = vi.fn(() => new Promise<Response>(() => {}));
    const msg = { body: { event: "repository" }, attempts: 2, ack: vi.fn(), retry: vi.fn() };
    const batch = { queue: WEBHOOK_QUEUE, messages: [msg] };
    const done = worker.queue(batch as unknown as Parameters<typeof worker.queue>[0], {
      ...env,
      SELF: { fetch } as unknown as Fetcher,
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(120_000);
    await done;
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(msg.ack).not.toHaveBeenCalled();
    expect(lines(warn).map((line) => line.event)).toEqual(["webhook.handoff_failed"]);
    warn.mockRestore();
    vi.useRealTimers();
  });

  test("can't be sent by anyone else", async () => {
    let sent!: Request;
    const { binding } = self((request) => {
      sent = request;
      return new Response(null, { status: 500 });
    });
    await deliverTwo(binding);
    const post = (body: string, headers: HeadersInit) => {
      const request = new Request("https://api.relayrunner.dev/api/internal/webhook-batch", {
        method: "POST",
        headers,
        body,
      });
      return worker.fetch(request as FetchRequest, env, ctx);
    };
    const body = await sent.text();
    expect((await post(body, {})).status).toBe(404);
    expect((await post(body, { "x-relayrunner-signature": "made-up" })).status).toBe(404);
    // A real signature only fits its own batch.
    expect((await post(body.replace("renamed", "deleted"), sent.headers)).status).toBe(404);
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await post(body, sent.headers)).status).toBe(200);
    // And only for a while.
    vi.setSystemTime(Date.now() + 3 * 60_000);
    expect((await post(body, sent.headers)).status).toBe(404);
    vi.useRealTimers();
  });
});
