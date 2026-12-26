import { expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import * as testing from "../testing.ts";
import { savedJobs } from "./saved-jobs.ts";

const DAY = Date.UTC(2026, 10, 3);
const MINUTE = 60_000;

test("a day keeps each job a runner ran or none took, with its run and kind written once", async () => {
  const env = await testing.createTestEnv();
  const db = createDb(env.DB);
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Saved jobs", "saved-jobs");
  const { installationId } = workspace;
  const repo = { repositoryId: 7, repositoryFullName: "acme/app", workflowName: "CI" };
  const onMachine = { name: "test", machineId: "machine-1", runnerGroupName: null };
  const jobs: Partial<typeof schema.jobTiming.$inferInsert>[] = [
    {},
    // The same kind of job in another run.
    { runId: 2, conclusion: "failure", ranSteps: false, queuedAt: null },
    // Two jobs on a machine, each with a label of its own.
    { ...onMachine, labels: ["rr-aaaaaaaaaaaa"] },
    { ...onMachine, labels: ["rr-bbbbbbbbbbbb"], runAttempt: 2, conclusion: "timed_out" },
    // One no runner took, a pick, a skipped one and the day after's.
    { runnerName: null, startedAt: null, conclusion: "cancelled" },
    { labels: ["relayrunner"] },
    { conclusion: "skipped" },
    { completedAt: new Date(DAY + 24 * 60 * MINUTE) },
  ];
  for (const [i, job] of jobs.entries())
    await db.insert(schema.jobTiming).values({
      id: 100 + i,
      installationId,
      ...repo,
      runId: 1,
      runAttempt: 1,
      name: "build",
      labels: ["ubuntu-latest"],
      runnerName: "runner",
      runnerGroupName: "GitHub Actions",
      conclusion: "success",
      ranSteps: true,
      queuedAt: new Date(DAY + i * MINUTE),
      startedAt: new Date(DAY + (i + 1) * MINUTE),
      completedAt: new Date(DAY + (i + 21) * MINUTE),
      ...job,
    });

  const kind = {
    repositoryId: 7,
    repository: "acme/app",
    workflow: "CI",
    name: "build",
    labels: '["ubuntu-latest"]',
    runnerGroupName: "GitHub Actions",
    machineId: null,
  };
  expect(
    await savedJobs.read(db, installationId, { from: DAY, to: DAY + 24 * 60 * MINUTE }),
  ).toEqual({
    runs: [
      [1, 1],
      [1, 2],
      [2, 1],
    ],
    kinds: [kind, { ...kind, ...onMachine, labels: '["rr-000000000000"]' }],
    run: [0, 0, 1, 0, 2],
    kind: [0, 1, 1, 0, 0],
    completedAt: [21, 23, 24, 25, 22].map((minutes) => DAY + minutes * MINUTE),
    runMs: [20, 20, 20, 0, 20].map((minutes) => minutes * MINUTE),
    waitMs: [MINUTE, MINUTE, MINUTE, null, null],
    // Ran and passed, ran and failed, never picked up, ran and its runner failed.
    is: [1 + 2, 1 + 2, 1 + 4, 16, 1 + 4 + 8],
  });
});
