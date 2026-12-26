import { beforeAll, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { readJobTypeSources } from "./job-type.ts";
import { rollUpSignals } from "../reports/signals.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { syncRepoJobTypes } from "./job-type-settings.ts";

// Each repo's .github/relayrunner.yml, by full name.
const files = new Map<string, string | null>();
// The repos whose file was asked for, in order.
const read: string[] = [];
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/repos-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/repos-api.ts")>()),
  repoFile: async (_token: string, repo: string, path: string) => {
    if (path !== ".github/relayrunner.yml") return null;
    read.push(repo);
    return files.get(repo) ?? null;
  },
}));

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

test("the hourly task copies job-types from relayrunner.yml, and they win over the dashboard", async () => {
  const { cookie } = await testing.signIn(env);
  const suffix = crypto.randomUUID().slice(0, 8);
  const { workspace } = await testing.createWorkspace(env, cookie, "Sync", `sync-${suffix}`);
  const db = createDb(env.DB);
  const repositoryId = Math.floor(Math.random() * 1e9);
  const fullName = `acme/infra-${suffix}`;
  const installationId = workspace.installationId!;
  await db.insert(schema.githubRepository).values({
    id: repositoryId,
    fullName,
    installationId,
    private: true,
    githubStateAt: new Date(),
  });
  const now = Date.now();
  await db.insert(schema.jobTiming).values({
    id: Math.floor(Math.random() * 1e9),
    installationId,
    repositoryId,
    repositoryFullName: fullName,
    runId: 1,
    runAttempt: 1,
    workflowName: "Infra",
    name: "plan",
    labels: ["ubuntu-latest"],
    runnerName: "GitHub Actions 1",
    startedAt: new Date(now - 120_000),
    completedAt: new Date(now - 60_000),
  });
  await db.insert(schema.jobTypeSetting).values({
    workspaceId: workspace.id,
    repositoryId,
    source: "dashboard",
    workflow: "Infra",
    job: "plan",
    type: "other",
    setAt: new Date(now),
  });
  await rollUpSignals(db, installationId, now);

  files.set(fullName, "job-types:\n  plan: plan\n  'deploy-*': deploy\n");
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(1);
  let types = await readJobTypeSources(db, workspace.id);
  expect(types(repositoryId, "Infra", "plan")).toEqual({ type: "plan", by: "repo" });
  expect(types(repositoryId, "Other", "deploy-eu")).toEqual({ type: "deploy", by: "repo" });

  // Unchanged: nothing to write. A broken file keeps the last good types.
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(0);
  files.set(fullName, "job-types: [plan]\n");
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(0);

  // More than D1 takes in one statement.
  const many = Array.from({ length: 45 }, (_, i) => `  'lint-${i}': lint\n`).join("");
  files.set(fullName, `job-types:\n  plan: plan\n${many}`);
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(1);
  types = await readJobTypeSources(db, workspace.id);
  for (const job of ["lint-0", "lint-44"])
    expect(types(repositoryId, "Infra", job)).toEqual({ type: "lint", by: "repo" });

  // Taken out of the file: the dashboard's pick shows again.
  files.set(fullName, "retry: true\n");
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(1);
  types = await readJobTypeSources(db, workspace.id);
  expect(types(repositoryId, "Infra", "plan")).toEqual({ type: "other", by: "dashboard" });
});

test("a busy installation's repos are counted over the whole week, the busiest first", async () => {
  const { cookie } = await testing.signIn(env);
  const suffix = crypto.randomUUID().slice(0, 8);
  const { workspace } = await testing.createWorkspace(env, cookie, "Busy", `busy-${suffix}`);
  const db = createDb(env.DB);
  const installationId = workspace.installationId!;
  const now = Date.now();
  // Above the first test's ids, which stay under 1e9.
  const base = 2e9;
  const repo = async (index: number, days: number[], perDay: number, removed = false) => {
    const id = base + index;
    const fullName = `acme/busy-${index}-${suffix}`;
    await db.insert(schema.githubRepository).values({
      id,
      fullName,
      installationId,
      private: true,
      githubStateAt: new Date(),
      removedAt: removed ? new Date() : null,
    });
    // Rows of other signals never count.
    for (const [signal, count] of Object.entries({ total: perDay, "short-jobs": 10_000 }))
      await db.insert(schema.signalDay).values(
        days.map((day) => ({
          installationId,
          day: new Date(utcDay(now) - day * DAY_MS),
          signal,
          repositoryId: id,
          repositoryFullName: fullName,
          subject: "",
          count,
          runMs: 0,
          cost: 0,
        })),
      );
    return fullName;
  };
  // The first ran the most jobs in one day, the second the most over the week.
  const oneDay = await repo(1, [0], 900);
  const allWeek = await repo(2, [0, 1, 2, 3, 4, 5, 6], 700);
  await repo(3, [1], 5, true);
  await repo(4, [9], 5);

  read.length = 0;
  await syncRepoJobTypes(env, installationId, now);
  expect(read).toEqual([allWeek, oneDay]);
});
