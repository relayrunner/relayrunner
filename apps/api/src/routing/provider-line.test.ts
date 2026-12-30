import { beforeEach, describe, expect, test } from "vitest";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { leaveInLine, type LineJob, lineJobs, tookRepoJob } from "./provider-line.ts";

const label = "groundbox-2vcpu";
const job = { runId: 9, label };
const other = (state: LineJob["state"], runId = 20, on = label): LineJob => ({
  repositoryId: 1,
  runId,
  label: on,
  state,
});

describe("leaveInLine", () => {
  test.each<[string, LineJob[], { noRerun: boolean; rerun: boolean }]>([
    ["nothing else there", [], { noRerun: false, rerun: false }],
    ["only waiting jobs", [other("waiting")], { noRerun: false, rerun: false }],
    ["the provider starts jobs", [other("started")], { noRerun: true, rerun: false }],
    [
      "it starts jobs of another size",
      [other("started", 20, "groundbox-8vcpu")],
      { noRerun: true, rerun: false },
    ],
    [
      "another provider starts jobs",
      [other("started", 20, "checklane-2vcpu"), other("waiting", 21)],
      { noRerun: false, rerun: false },
    ],
    [
      "it starts jobs and another run waits on the label",
      [other("started"), other("waiting", 21)],
      { noRerun: true, rerun: true },
    ],
    [
      "it starts jobs and only the job's own run waits on the label",
      [other("started"), other("waiting", 9), other("waiting", 21, "groundbox-8vcpu")],
      { noRerun: true, rerun: false },
    ],
    [
      "a long job runs there and nothing starts",
      [other("running"), other("waiting", 21)],
      { noRerun: true, rerun: false },
    ],
  ])("%s", (_name, jobs, { noRerun, rerun }) => {
    expect(leaveInLine(jobs, "groundbox", job, false)).toBe(noRerun);
    expect(leaveInLine(jobs, "groundbox", job, true)).toBe(rerun);
  });
});

test("only a runner that took a job of the repo shows the provider can see it", () => {
  expect(tookRepoJob([other("started")], "groundbox", 1)).toBe(true);
  expect(tookRepoJob([other("running", 20, "groundbox-8vcpu")], "groundbox", 1)).toBe(true);
  expect(tookRepoJob([other("waiting")], "groundbox", 1)).toBe(false);
  expect(tookRepoJob([other("started")], "groundbox", 2)).toBe(false);
  expect(tookRepoJob([other("started", 20, "checklane-2vcpu")], "groundbox", 1)).toBe(false);
});

describe("lineJobs", () => {
  let env: Env;
  const now = Date.now();
  const ago = (minutes: number | null) => (minutes === null ? null : now - minutes * 60_000);
  // Minutes ago the job was first seen, started and completed.
  const seen = async (
    id: number,
    runner: string | null,
    [created, started, completed]: [number, number | null, number | null],
    installationId = 7,
  ) =>
    env.DB.prepare(
      "insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, labels, runner_name, created_at, updated_at, started_at, completed_at) values (?1, ?2, 1, 'acme/app', ?1, 1, 'test', ?3, ?4, ?5, ?5, ?6, ?7)",
    )
      .bind(
        id,
        installationId,
        JSON.stringify([label]),
        runner,
        ago(created),
        ago(started),
        ago(completed),
      )
      .run();
  const read = async () =>
    Object.fromEntries(
      (await lineJobs(createDb(env.DB), 7, now)).map(({ runId, state }) => [runId, state]),
    );

  beforeEach(async () => {
    env = await createTestEnv();
    for (const id of [7, 8])
      await env.DB.prepare(
        "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (?1, ?1, 'acme', 'Organization', 1, 1)",
      )
        .bind(id)
        .run();
  });

  test("tells waiting, started and running jobs apart", async () => {
    await seen(1, null, [30, null, null]);
    await seen(2, "gbx-2", [30, 5, null]);
    await seen(3, "gbx-3", [30, 5, 1]);
    await seen(4, "gbx-4", [30, 25, null]);
    expect(await read()).toEqual({ 1: "waiting", 2: "started", 3: "started", 4: "running" });
  });

  test("leaves out jobs that say nothing about the provider", async () => {
    // Cancelled before a runner took it, ended by a takeover, started too long ago, another account's.
    await seen(1, null, [30, 5, 5]);
    await seen(2, "relayrunner-move-1", [30, 5, 5]);
    await seen(3, "gbx-3", [30, 25, 1]);
    await seen(4, "gbx-4", [30, 5, 1], 8);
    // Held back by an approval.
    await seen(5, null, [30, null, null]);
    await env.DB.prepare(
      "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, labels, head_sha, github_created_at, created_at, updated_at) values (5, 7, 1, 'acme/app', 5, 1, 'test', 'job', 'waiting', '[]', 'abc', 1, 1, 1)",
    ).run();
    expect(await read()).toEqual({});
  });
});
