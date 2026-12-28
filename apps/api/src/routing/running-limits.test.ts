import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createDb } from "../db/index.ts";
import { createTestEnv, onPostgres } from "../testing.ts";
import {
  HOLD_MS,
  labelVcpus,
  openHolds,
  type RunningHold,
  runningLimitOn,
  type SeenJob,
  seenJobs,
} from "./running-limits.ts";

const NOW = 1_000_000_000_000;

describe("runningLimitOn", () => {
  const max = { limit: 32, unit: "vcpus" as const };

  test("a job fits until the limit is used up", () => {
    const used = Array.from({ length: 7 }, () => "depot-ubuntu-24.04-4");
    expect(runningLimitOn(used, "depot", "depot-ubuntu-24.04-4", max)).toBeNull();
    expect(
      runningLimitOn([...used, "depot-ubuntu-24.04"], "depot", "depot-ubuntu-24.04-4", max),
    ).toEqual({ used: 30, needs: 4, limit: 32, unit: "vcpus" });
  });

  test("a job bigger than the limit never fits", () => {
    expect(runningLimitOn([], "depot", "depot-ubuntu-24.04-64", max)).toMatchObject({
      used: 0,
      needs: 64,
    });
  });

  test("counts jobs one by one, leaving out other providers and macOS", () => {
    const labels = ["depot-ubuntu-24.04-16", "ubuntu-latest", "depot-macos-15"];
    const jobs = (limit: number) =>
      runningLimitOn(labels, "depot", "depot-ubuntu-24.04", { limit, unit: "jobs" });
    expect(jobs(2)).toBeNull();
    expect(jobs(1)).toEqual({ used: 1, needs: 1, limit: 1, unit: "jobs" });
  });

  test("reads each provider's sizes from its labels", () => {
    const sizes = (key: Parameters<typeof labelVcpus>[0], ...labels: string[]) =>
      labels.map((label) => labelVcpus(key, label));
    expect(sizes("github", "ubuntu-latest", "ubuntu-slim", "acme-16core", "acme-big")).toEqual([
      2, 1, 16, 2,
    ]);
    expect(
      sizes("github", "macos-latest", "macos-15-intel", "macos-15-large", "macos-latest-xlarge"),
    ).toEqual([3, 4, 12, 5]);
    expect(sizes("runs-on", "runs-on=123/runner=8cpu-linux-x64")).toEqual([8]);
    expect(sizes("blacksmith", "blacksmith-4vcpu-ubuntu-2404")).toEqual([4]);
    expect(sizes("namespace", "nscloud-ubuntu-24.04-amd64-8x16")).toEqual([8]);
  });

  test("a label that doesn't say its size counts as 2 vCPU, unless its shape is known", () => {
    const label = "namespace-profile-big";
    expect(labelVcpus("namespace", label)).toBe(2);
    expect(labelVcpus("namespace", label, () => ({ vcpus: 16 }) as never)).toBe(16);
  });
});

describe("openHolds", () => {
  const hold = (name: string, at: number, runId = 1): RunningHold & { name: string } => ({
    name,
    runId,
    label: "depot-ubuntu-24.04",
    at,
  });
  const seen = (seenAt: number, runId = 1): SeenJob => ({
    runId,
    label: "depot-ubuntu-24.04",
    seenAt,
    done: false,
  });
  const open = (holds: RunningHold[], jobs: SeenJob[]) =>
    openHolds(holds, jobs, NOW)
      .map((each) => (each as RunningHold & { name: string }).name)
      .toSorted();

  test("each job settles one hold of its own run", () => {
    const holds = [hold("a", NOW - 9_000), hold("b", NOW - 8_000), hold("c", NOW - 7_000, 2)];
    expect(open(holds, [seen(NOW - 1_000)])).toEqual(["a", "c"]);
    expect(open(holds, [seen(NOW - 1_000), seen(NOW - 500)])).toEqual(["c"]);
  });

  test("a job from before the pick isn't the one it sent", () => {
    // The older hold takes the older job, whichever order they're listed in.
    const holds = [hold("old", NOW - 9_000), hold("new", NOW - 2_000)];
    expect(open(holds, [seen(NOW - 5_000)])).toEqual(["new"]);
    expect(open(holds, [seen(NOW - 1_000), seen(NOW - 5_000)])).toEqual([]);
  });

  test("a hold whose job never came lets go", () => {
    expect(open([hold("a", NOW - HOLD_MS)], [])).toEqual([]);
  });
});

describe("seenJobs", () => {
  let env: Env;
  beforeEach(async () => {
    env = await createTestEnv();
    await env.DB.prepare(
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'User', ?1, ?1)",
    )
      .bind(NOW)
      .run();
  });
  const add = (id: number, seenAgoMs: number, finishedAgoMs: number | null = null) =>
    env.DB.prepare(
      "insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, labels, completed_at, created_at, updated_at) values (?1, 7, 1, 'acme/app', ?1, 1, 'test', '[\"depot-ubuntu-24.04\"]', ?2, ?3, ?3)",
    )
      .bind(id, finishedAgoMs === null ? null : NOW - finishedAgoMs, NOW - seenAgoMs)
      .run();

  test("reads unfinished jobs, and the ones that just finished as done", async () => {
    await add(1, 60_000);
    await add(2, 60_000, 30_000);
    await add(3, 60 * 60_000, 10 * 60_000);
    // Its `completed` webhook never came.
    await add(4, 7 * 60 * 60_000);
    // Held back by an approval.
    await add(5, 60_000);
    await env.DB.prepare(
      "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at) values (5, 7, 1, 'acme/app', 5, 1, 'job', 'test', '[]', 'abc', 'waiting', ?1, ?1, ?1)",
    )
      .bind(NOW)
      .run();
    const jobs = await seenJobs(createDb(env.DB), 7, NOW);
    expect(jobs.map(({ runId, done }) => [runId, done])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  test.skipIf(onPostgres)("never reads the whole table, whatever its statistics say", async () => {
    await add(1, 60_000);
    // Statistics from when the table was small make a full read look cheap.
    await env.DB.exec("analyze");
    await env.DB.exec(
      "update sqlite_stat1 set stat = '10 10 10' where idx = 'job_timing_installation_idx'",
    );
    await env.DB.exec("analyze sqlite_schema");
    const prepare = vi.spyOn(env.DB, "prepare");
    await seenJobs(createDb(env.DB), 7, NOW);
    const queries = prepare.mock.calls.map(([query]) => query);
    prepare.mockRestore();
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      const { results } = await env.DB.prepare(`explain query plan ${query}`)
        .bind(...(query.match(/\?/g) ?? []).map(() => null))
        .all<{ detail: string }>();
      expect(results.map(({ detail }) => detail).join("\n")).not.toMatch(/^SCAN/m);
    }
  });
});
