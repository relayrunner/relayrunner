import { beforeAll, describe, expect, test, vi } from "vitest";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { placeHold } from "../holds.ts";
import * as testing from "../testing.ts";
import { releaseRouteHolds } from "./webhook-queue.ts";

const runCompleted = vi.fn(async () => true);
const getByName = vi.fn(() => ({ runCompleted }));
let env: Env;
beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    PROVIDER_RUNNER: { getByName },
  } as unknown as Env;
});

type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

function run(action: string, installationId: number | null): RunMessage {
  return {
    event: "workflow_run",
    deliveryId: "d-run",
    action,
    installationId,
    receivedAt: new Date().toISOString(),
    repository: { id: 501, fullName: "acme/api" },
    run: { id: 9001, runAttempt: 2 },
  } as unknown as RunMessage;
}

describe("releaseRouteHolds", () => {
  test("a finished run asks each of the workspace's held routes, and nothing else", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "routes", "routes");
    const { workspace: other } = await testing.createWorkspace(env, cookie, "other", "other");
    const db = createDb(env.DB);
    await db.insert(schema.balanceCredit).values(
      [workspace.id, other.id].map((workspaceId, i) => ({
        id: `credit-${i}`,
        workspaceId,
        githubAccountId: 77,
        amountMicros: 10_000_000,
        source: "stripe",
        idempotencyKey: `pi_routes_${i}`,
        createdAt: new Date(),
      })),
    );
    const hold = (workspaceId: string, holdId: string, label: string) =>
      placeHold(db, {
        holdId,
        requestId: holdId.startsWith("route:") ? null : holdId,
        workspaceId,
        provider: "mock",
        label,
        amountMicros: 216_000,
        vcpus: 2,
        at: Date.now(),
      });
    await hold(workspace.id, "route:label-a", "label-a");
    await hold(workspace.id, "req-started", "label-b");
    await hold(other.id, "route:label-c", "label-c");

    await releaseRouteHolds(env, db, run("in_progress", workspace.installationId));
    expect(getByName).not.toHaveBeenCalled();

    await releaseRouteHolds(env, db, run("completed", workspace.installationId));
    expect(getByName.mock.calls).toEqual([["label-a"]]);
    expect(runCompleted).toHaveBeenCalledWith({ repositoryId: 501, runId: 9001, runAttempt: 2 });
  });
});
