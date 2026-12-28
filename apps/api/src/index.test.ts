import { beforeAll, expect, test, vi } from "vitest";
import { WEBHOOK_DLQ } from "@relayrunner/github-webhooks";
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
