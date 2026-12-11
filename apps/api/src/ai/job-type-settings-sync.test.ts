import { beforeAll, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { readJobTypeSources } from "./job-type.ts";
import { syncRepoJobTypes } from "./job-type-settings.ts";

// Each repo's .github/relayrunner.yml, by full name.
const files = new Map<string, string | null>();
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/repos-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/repos-api.ts")>()),
  repoFile: async (_token: string, repo: string, path: string) =>
    path === ".github/relayrunner.yml" ? (files.get(repo) ?? null) : null,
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

  files.set(fullName, "job-types:\n  plan: plan\n  'deploy-*': deploy\n");
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(1);
  let types = await readJobTypeSources(db, workspace.id);
  expect(types(repositoryId, "Infra", "plan")).toEqual({ type: "plan", by: "repo" });
  expect(types(repositoryId, "Other", "deploy-eu")).toEqual({ type: "deploy", by: "repo" });

  // Unchanged: nothing to write. A broken file keeps the last good types.
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(0);
  files.set(fullName, "job-types: [plan]\n");
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(0);

  // Taken out of the file: the dashboard's pick shows again.
  files.set(fullName, "retry: true\n");
  expect(await syncRepoJobTypes(env, installationId, now)).toBe(1);
  types = await readJobTypeSources(db, workspace.id);
  expect(types(repositoryId, "Infra", "plan")).toEqual({ type: "other", by: "dashboard" });
});
