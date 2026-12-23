import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createDb } from "../db/index.ts";
import { createTestEnv } from "../testing.ts";
import { DAY_MS } from "../time.ts";
import { addWait, longWaits, noteGitHubWait } from "./long-waits.ts";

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

describe("noteGitHubWait", () => {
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
  });

  // A job GitHub made 30 minutes ago that starts now. `queued`: minutes since its row was written.
  async function starts({
    label = "ubuntu-latest",
    status = "queued",
    queued = 30,
    created = 30,
    action = "in_progress",
  } = {}) {
    await env.DB.prepare(
      "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at) values (1, 7, 1, 'acme/one', 9, 1, 'job', 'test', ?1, 'abc', ?2, ?3, ?3, ?4)",
    )
      .bind(JSON.stringify([label]), status, ago(created), ago(queued))
      .run();
    const message = {
      event: "workflow_job",
      action,
      job: {
        id: 1,
        labels: [label],
        createdAt: new Date(ago(created)).toISOString(),
        startedAt: new Date(now).toISOString(),
      },
    } as unknown as Extract<WebhookMessage, { event: "workflow_job" }>;
    await noteGitHubWait(env, createDb(env.DB), message, "w1");
  }

  test("counts a job that waited over 10 minutes", async () => {
    await starts();
    expect(jobWaited).toHaveBeenCalledExactlyOnceWith("github");
  });

  test.each([
    ["one that started soon", { created: 5, queued: 5 }],
    ["time spent on an approval", { queued: 2 }],
    ["a redelivery", { status: "in_progress" }],
    ["one that didn't start", { action: "completed" }],
    ["a macOS job", { label: "macos-15" }],
    ["another provider's job", { label: "depot-ubuntu-24.04" }],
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
