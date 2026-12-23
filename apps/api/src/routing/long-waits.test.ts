import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createDb } from "../db/index.ts";
import { createTestEnv } from "../testing.ts";
import { DAY_MS } from "../time.ts";
import { addWait, longWaits, noteLongWait } from "./long-waits.ts";

describe("addWait and longWaits", () => {
  test("count the last 7 days, and drop the ones before", () => {
    const now = Date.UTC(2026, 11, 23, 12);
    let days = addWait({}, now - 7 * DAY_MS);
    days = addWait(days, now - 6 * DAY_MS);
    days = addWait(addWait(days, now), now);
    expect(longWaits([["github", days]], now)).toEqual([{ key: "github", jobs: 3 }]);
    expect(Object.keys(days)).toHaveLength(2);
    expect(longWaits([["github", days]], now + 7 * DAY_MS)).toEqual([]);
  });
});

describe("noteLongWait", () => {
  const now = Date.now();
  const ago = (minutes: number) => now - minutes * 60_000;
  const jobWaited = vi.fn();
  let env: Env;

  beforeEach(async () => {
    jobWaited.mockReset();
    env = {
      ...(await createTestEnv()),
      ROUTER: { getByName: () => ({ jobWaited }) },
    } as unknown as Env;
    await env.DB.prepare(
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
    )
      .bind(now)
      .run();
  });

  // A job GitHub made 30 minutes ago that starts now. `queued`: minutes since its row was written.
  async function starts({
    label = "ubuntu-latest",
    status = "queued",
    queued = 30,
    created = 30,
    action = "in_progress",
    routed = undefined as string | undefined,
  } = {}) {
    await env.DB.prepare(
      "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at) values (1, 7, 1, 'acme/one', 9, 1, 'job', 'test', ?1, 'abc', ?2, ?3, ?3, ?4)",
    )
      .bind(JSON.stringify([label]), status, ago(created), ago(queued))
      .run();
    await env.DB.prepare(
      "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, runner, skipped, not_in_order, machine, github, created_at) values ('w1', 1, 9, 1, ?1, '[]', '[]', '[]', '[]', ?2)",
    )
      .bind(routed ?? label, now)
      .run();
    const message = {
      event: "workflow_job",
      action,
      repository: { id: 1 },
      job: {
        id: 1,
        runId: 9,
        labels: [label],
        createdAt: new Date(ago(created)).toISOString(),
        startedAt: new Date(now).toISOString(),
      },
    } as unknown as Extract<WebhookMessage, { event: "workflow_job" }>;
    await noteLongWait(env, createDb(env.DB), message, "w1");
  }

  test.each([
    ["ubuntu-latest", "github"],
    ["groundbox-2vcpu", "groundbox"],
  ])("counts a job on %s that waited over 10 minutes", async (label, key) => {
    await starts({ label });
    expect(jobWaited).toHaveBeenCalledExactlyOnceWith(key);
  });

  test.each([
    ["one that started soon", { created: 5, queued: 5 }],
    ["time spent on an approval", { queued: 2 }],
    ["a redelivery", { status: "in_progress" }],
    ["one that didn't start", { action: "completed" }],
    ["a macOS job", { label: "macos-15" }],
    ["a job on a machine", { label: "rr-0123456789ab" }],
    ["one that names the label itself", { routed: "groundbox-2vcpu" }],
  ])("doesn't count %s", async (_name, job) => {
    await starts(job);
    expect(jobWaited).not.toHaveBeenCalled();
  });

  test("a failure doesn't stop the webhook", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    jobWaited.mockRejectedValue(new Error("unreachable"));
    await expect(starts()).resolves.toBeUndefined();
  });
});
