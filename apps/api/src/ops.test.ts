import { beforeAll, describe, expect, test } from "vitest";
import { app } from "./app.ts";
import type { Env } from "./env.ts";
import * as testing from "./testing.ts";
import { agentFlows } from "./testing-agent.ts";

let env: Env;
const { signInAgent } = agentFlows(() => env);

beforeAll(async () => {
  env = await testing.createTestEnv();
});

function call(path: string, token: string) {
  return app.request(`/api${path}`, { headers: { authorization: `Bearer ${token}` } }, env);
}

async function json<T = Record<string, unknown>>(path: string, token: string) {
  const response = await call(path, token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as T;
}

/** An operator with a workspace, signed in to the ops MCP server. */
async function operator(name: string, slug: string) {
  const op = await testing.signInOperator(env);
  const { workspace, cookie } = await testing.createWorkspace(env, op.cookie, name, slug);
  const { access_token } = await signInAgent(cookie, { resource: env.OPS_MCP_URL });
  return { ...op, workspace, cookie, token: access_token };
}

describe("ops sign-in", () => {
  test("only operators get a token for the ops server, and it only opens /api/ops", async () => {
    const op = await operator("Ops Co", "ops-co");
    expect(await json("/ops/me", op.token)).toEqual({ userId: op.user.id });
    // The ops token isn't a public MCP server token.
    expect((await call("/me", op.token)).status).toBe(401);
    // And a public MCP server token doesn't open /api/ops, even an operator's.
    const other = await testing.signInOperator(env);
    const jar = await testing.createWorkspace(env, other.cookie, "Other Ops Co", "other-ops-co");
    const { access_token: publicToken } = await signInAgent(jar.cookie);
    expect((await call("/ops/status", publicToken)).status).toBe(401);

    const member = await testing.signIn(env);
    const { cookie } = await testing.createWorkspace(env, member.cookie, "Member Co", "member-co");
    await expect(signInAgent(cookie, { resource: env.OPS_MCP_URL })).rejects.toThrow(
      /not_an_operator/,
    );
  });

  test("a token for the old host's URL works too", async () => {
    const op = await testing.signInOperator(env);
    const { cookie } = await testing.createWorkspace(env, op.cookie, "Old Ops", "old-ops");
    const { access_token } = await signInAgent(cookie, {
      resource: `${env.AGENTS_FALLBACK_ORIGIN}/ops`,
    });
    expect(await json("/ops/me", access_token)).toEqual({ userId: op.user.id });
  });

  test("checks the operator role on every call", async () => {
    const op = await operator("Demoted Co", "demoted-co");
    await env.DB.prepare("update user set role = null where id = ?").bind(op.user.id).run();
    expect((await call("/ops/status", op.token)).status).toBe(403);
  });

  test("answers 404 when no ops server is configured", async () => {
    const op = await operator("Unset Co", "unset-co");
    const response = await app.request(
      "/api/ops/status",
      { headers: { authorization: `Bearer ${op.token}` } },
      { ...env, OPS_MCP_URL: undefined },
    );
    expect(response.status).toBe(404);
  });
});

describe("/api/ops", () => {
  test("reports status, finds workspaces and users, and lists integration problems", async () => {
    const op = await operator("Globex Ops", "globex-ops");
    expect(await json("/ops/status", op.token)).toMatchObject({
      healthIssues: expect.any(Array),
      deadLetters: { last24h: 0 },
      routing: { relays: expect.any(Number) },
    });

    const found = await json<{ workspaces: unknown[] }>("/ops/workspaces?q=globex", op.token);
    expect(found.workspaces).toEqual([
      expect.objectContaining({
        id: op.workspace.id,
        members: [expect.objectContaining({ userId: op.user.id, role: "owner" })],
      }),
    ]);
    expect((await call("/ops/workspaces?q=g", op.token)).status).toBe(400);

    const users = await json<{ users: unknown[] }>(`/ops/users?q=${op.user.email}`, op.token);
    expect(users.users).toEqual([
      expect.objectContaining({
        id: op.user.id,
        role: "operator",
        workspaces: [expect.objectContaining({ id: op.workspace.id, role: "owner" })],
      }),
    ]);

    expect(await json("/ops/integrations", op.token)).toEqual({ problems: expect.any(Array) });
    expect((await call("/ops/routing?range=7d", op.token)).status).toBe(200);
    expect((await call("/ops/routing?range=1y", op.token)).status).toBe(400);
  });

  test("traces a routed run by job or run id", async () => {
    const op = await operator("Trace Co", "trace-co");
    const { id: installationId } = (await env.DB.prepare(
      "select installation_id as id from workspace where id = ?",
    )
      .bind(op.workspace.id)
      .first<{ id: number }>())!;
    const now = Date.now();
    const insertJob = (id: number, kind: string, name: string, label: string) =>
      env.DB.prepare(
        `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id,
          run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at)
         values (?, ?, 7, 'trace-co/app', 900, 1, ?, ?, ?, 'abc', 'completed', ?, ?, ?)`,
      )
        .bind(id, installationId, kind, name, JSON.stringify([label]), now + id, now, now)
        .run();
    await insertJob(501, "pick", "relay", "relayrunner");
    await insertJob(502, "job", "test", "ubuntu-latest");
    await env.DB.prepare(
      `insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, runner,
        skipped, not_in_order, machine, github, created_at)
       values (?, 7, 900, 1, 'github', 'ubuntu-latest', ?, '[]', '[]', '["ubuntu-latest"]', ?)`,
    )
      .bind(op.workspace.id, JSON.stringify([{ key: "machine", reason: "offline" }]), now)
      .run();

    const trace = await json<{ jobs: { id: number }[]; decisions: unknown[] }>(
      "/ops/trace?job=502",
      op.token,
    );
    expect(trace).toMatchObject({
      runId: 900,
      repository: "trace-co/app",
      workspaceId: op.workspace.id,
    });
    expect(trace.jobs.map((job) => job.id)).toEqual([501, 502]);
    expect(trace.decisions).toEqual([
      expect.objectContaining({ step: "github", skipped: [{ key: "machine", reason: "offline" }] }),
    ]);
    expect((await call("/ops/trace?run=900", op.token)).status).toBe(200);
    expect((await call("/ops/trace?job=1", op.token)).status).toBe(404);
    expect((await call("/ops/trace", op.token)).status).toBe(400);
    expect((await call("/ops/trace?job=1&run=2", op.token)).status).toBe(400);
  });

  test("builds the digest for a day or week without posting it", async () => {
    const op = await operator("Digest Co", "digest-co");
    expect(await json("/ops/digest?day=2026-12-01", op.token)).toMatchObject({
      kind: "daily",
      since: "2026-12-01T05:00:00.000Z",
      until: "2026-12-02T05:00:00.000Z",
      text: expect.stringContaining("Daily digest"),
    });
    expect(await json("/ops/digest?kind=weekly&day=2026-12-07", op.token)).toMatchObject({
      since: "2026-12-01T05:00:00.000Z",
      until: "2026-12-08T05:00:00.000Z",
    });
    expect((await call("/ops/digest?day=yesterday", op.token)).status).toBe(400);
  });
});
