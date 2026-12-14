import { expect, test, vi } from "vitest";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { recordOutcomes, sendHealthAlerts } from "./health-issues.ts";
import { machineIssue } from "./machine-issues.ts";
import * as testing from "../testing.ts";

test("operator health alerts name the workspace, runner, owner and GitHub account instead of ids", async () => {
  const base = await testing.createTestEnv();
  const env = {
    ...base,
    OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x",
    DASHBOARD_URL: "https://app.example.com",
  } as Env;
  const { cookie, user } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme-gh");
  await env.DB.prepare(
    "insert into machine (id, workspace_id, user_id, name, os, arch, source, sharing, created_at, updated_at) values ('m1', ?1, ?2, 'build-box', 'linux', 'x64', 'connect', 'anyone', ?3, ?3), ('m2', ?1, null, 'rack-01', 'linux', 'x64', 'github', 'anyone', ?3, ?3)",
  )
    .bind(workspace.id, user.id, Date.now())
    .run();
  const db = createDb(env.DB);
  const at = new Date(Date.UTC(2026, 11, 13));
  await recordOutcomes(
    db,
    [
      machineIssue(workspace.id, "m1", "its disk is full"),
      machineIssue(workspace.id, "m2", "its last 3 jobs failed in setup"),
      {
        key: `integration:provider-token:${workspace.id}:blacksmith`,
        kind: "integration",
        error: "Blacksmith rejected its API token",
      },
      { key: `lost:weekly-digest:${workspace.id}`, kind: "lost", error: "D1 refused" },
      { key: "machine:gone:gone", kind: "machine", error: "its disk is full" },
    ],
    at,
  );
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("ok"));
  await sendHealthAlerts(env, at, fetcher as unknown as typeof fetch);
  const body = JSON.parse(fetcher.mock.calls[0]![1].body as string) as { text: string };
  const acme = `*<https://app.example.com/admin/workspaces/${workspace.id}|Acme>*`;
  expect(body.text.split("\n").sort()).toEqual(
    [
      `${acme}: build-box (${user.name}'s machine) is skipped because its disk is full. Its owners and admins were emailed.`,
      `${acme}: rack-01 (self-hosted runner) is skipped because its last 3 jobs failed in setup. Its owners and admins were emailed.`,
      `${acme}: Blacksmith rejected its API token. Its owners and admins were emailed.`,
      `${acme}: The weekly digest email ran out of tries and won't run again: D1 refused`,
      // A machine that's gone keeps its key.
      "machine:gone:gone is skipped because its disk is full. Its owners and admins were emailed.",
    ].sort(),
  );
});

test("a failing installation task names its workspace and GitHub account", async () => {
  const env = {
    ...(await testing.createTestEnv()),
    OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x",
    DASHBOARD_URL: "https://app.example.com",
  } as Env;
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme Inc", "acme-inc");
  const db = createDb(env.DB);
  const at = new Date(Date.UTC(2026, 11, 13));
  const key = `task:signals:${workspace.installationId}`;
  for (let i = 0; i < 4; i += 1)
    await recordOutcomes(db, [{ key, kind: "task", error: "Status 502." }], at);
  for (let i = 0; i < 3; i += 1)
    await recordOutcomes(db, [{ key: "cron:sync", kind: "cron", error: "boom" }], at);
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("ok"));
  await sendHealthAlerts(env, at, fetcher as unknown as typeof fetch);
  const body = JSON.parse(fetcher.mock.calls[0]![1].body as string) as { text: string };
  expect(body.text.split("\n").sort()).toEqual(
    [
      `*<https://app.example.com/admin/workspaces/${workspace.id}|Acme Inc>*: The signals task for acme-inc failed 4 times in a row since ${at.toISOString()}: Status 502.`,
      `The sync cron task failed 3 times in a row since ${at.toISOString()}: boom`,
    ].sort(),
  );
});
