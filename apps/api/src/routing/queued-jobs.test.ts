import { describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import * as testing from "../testing.ts";
import { claimedByQueued, type IdleAdded, othersQueuedOn, queuedJobs } from "./queued-jobs.ts";

const runner = (id: string, labels: string[], more: Partial<IdleAdded> = {}): IdleAdded => ({
  machine: { id, name: id, online: true, state: "idle", labels },
  repositoryId: null,
  ...more,
});
const anyone = () => true;

describe("claimedByQueued", () => {
  test("a queued job takes one idle runner with all its labels, whatever their case", () => {
    const idle = [runner("a", ["self-hosted", "check"]), runner("b", ["self-hosted", "check"])];
    const claimed = claimedByQueued(idle, [{ repositoryId: 1, labels: ["Check"] }], anyone);
    expect(claimed).toEqual(new Set(["a"]));
  });

  test("a runner without every label stays free", () => {
    const idle = [runner("a", ["self-hosted", "linux"])];
    expect(claimedByQueued(idle, [{ repositoryId: 1, labels: ["check"] }], anyone).size).toBe(0);
  });

  test("of the runners a queued job could take, it gets one the routed job can't use first", () => {
    const idle = [runner("gpu", ["self-hosted", "gpu"]), runner("plain", ["self-hosted"])];
    const claimed = claimedByQueued(
      idle,
      [{ repositoryId: 1, labels: ["self-hosted"] }],
      (machine) => machine.labels.includes("gpu"),
    );
    expect(claimed).toEqual(new Set(["plain"]));
  });

  test("a repo runner only counts its own repo's jobs, and a selected group only its repos", () => {
    const idle = [
      runner("repo", ["self-hosted"], { repositoryId: 2 }),
      runner("org", ["self-hosted"], {
        access: {
          groupId: 1,
          groupName: "g",
          visibility: "selected",
          restrictedToWorkflows: false,
          allowsPublicRepositories: false,
          repositoryIds: [3],
        },
      }),
    ];
    expect(claimedByQueued(idle, [{ repositoryId: 1, labels: ["self-hosted"] }], anyone).size).toBe(
      0,
    );
    expect(claimedByQueued(idle, [{ repositoryId: 3, labels: ["self-hosted"] }], anyone)).toEqual(
      new Set(["org"]),
    );
  });
});

// One job per status on `labels`. A null status is a job with no workflow_job row.
async function storedJobs(labels: string[], statuses: (string | null)[]) {
  const env = await testing.createTestEnv();
  const db = createDb(env.DB);
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme");
  const { installationId } = workspace;
  const now = Date.now();
  for (const [index, status] of statuses.entries()) {
    const id = index + 1;
    const row = {
      id,
      installationId,
      repositoryId: id,
      repositoryFullName: "acme/api",
      runId: id,
      runAttempt: 1,
      name: "deploy",
      labels,
    };
    await db.insert(schema.jobTiming).values({ ...row, queuedAt: new Date(now - 1000 + id) });
    if (status)
      await db
        .insert(schema.workflowJob)
        .values({ ...row, kind: "job", headSha: "abc", status, githubCreatedAt: new Date(now) });
  }
  return { db, installationId, now };
}

test("a job held by an approval or a concurrency group takes no idle runner", async () => {
  const { db, installationId, now } = await storedJobs(
    ["self-hosted", "linux"],
    ["waiting", "pending", "queued", null],
  );
  const queued = await queuedJobs(db, installationId, now);
  expect(queued.map((job) => job.repositoryId)).toEqual([3, 4]);
});

test("a held job on an added runner's own label isn't another queued job", async () => {
  const label = "rr-runner-0a1b2c3d";
  const { db, installationId, now } = await storedJobs([label], ["waiting", "pending", "queued"]);
  expect(await othersQueuedOn(db, installationId, label, 3, now)).toBe(false);
  expect(await othersQueuedOn(db, installationId, label, 1, now)).toBe(true);
});
