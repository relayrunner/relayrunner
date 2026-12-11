import { beforeAll, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { readJobTypeSources } from "./job-type.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

test("an owner sets a job's type, custom names included, and clears it", async () => {
  const { cookie } = await testing.signIn(env);
  const suffix = crypto.randomUUID().slice(0, 8);
  const { workspace, cookie: jar } = await testing.createWorkspace(
    env,
    cookie,
    "Types",
    `types-${suffix}`,
  );
  const db = createDb(env.DB);
  const repositoryId = Math.floor(Math.random() * 1e9);
  await db.insert(schema.githubRepository).values({
    id: repositoryId,
    fullName: `acme/infra-${suffix}`,
    installationId: workspace.installationId,
    private: true,
    githubStateAt: new Date(),
  });
  const put = (body: unknown) =>
    testing.call(env, `/workspaces/${workspace.id}/job-types`, jar, body, "PUT");
  const job = { repositoryId, workflow: "Infra #12", job: "plan (prod)" };

  expect((await put({ ...job, type: "Plan" })).status).toBe(200);
  // Run-specific parts of the workflow's name and the matrix leg don't matter.
  let types = await readJobTypeSources(db, workspace.id);
  expect(types(repositoryId, "Infra #13", "plan (staging)")).toEqual({
    type: "Plan",
    by: "dashboard",
  });

  expect((await put({ ...job, type: "Tests" })).status).toBe(200);
  types = await readJobTypeSources(db, workspace.id);
  expect(types(repositoryId, "Infra #13", "plan")).toEqual({ type: "test", by: "dashboard" });

  expect((await put({ ...job, type: null })).status).toBe(200);
  types = await readJobTypeSources(db, workspace.id);
  expect(types(repositoryId, "Infra #13", "plan")).toEqual({ type: null, by: null });

  expect((await put({ ...job, type: "" })).status).toBe(400);
  expect((await put({ ...job, repositoryId: 1, type: "lint" })).status).toBe(404);

  const events = await db
    .select({ type: schema.activityEvent.type })
    .from(schema.activityEvent)
    .all();
  expect(events.filter((event) => event.type === "settings.job_type").length).toBeGreaterThan(0);
});
