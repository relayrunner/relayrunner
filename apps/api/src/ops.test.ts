import { beforeAll, describe, expect, test } from "vitest";
import { app } from "./app.ts";
import type { Env } from "./env.ts";
import * as testing from "./testing.ts";
import { accessEnv, accessJwt } from "./testing-access.ts";

const OPS_AUD = "aud-ops";
let env: Env;

beforeAll(async () => {
  env = { ...(await testing.createTestEnv()), ...accessEnv, OPS_ACCESS_AUD: OPS_AUD };
});

async function call(path: string, jwt: string | null) {
  const headers = new Headers();
  if (jwt) headers.set("Cf-Access-Jwt-Assertion", jwt);
  return app.request(`/api/ops${path}`, { headers }, env);
}

const asPerson = (email: string) => accessJwt({ email, aud: OPS_AUD });

describe("/api/ops", () => {
  test("needs the ops app's JWT for a person who is an operator", async () => {
    const op = await testing.signInOperator(env);
    const regular = await testing.signIn(env);
    expect((await call("/status", null)).status).toBe(403);
    // The admin views app's token doesn't open these routes.
    expect((await call("/status", await accessJwt({ email: op.user.email }))).status).toBe(403);
    // Nor does a service token.
    expect((await call("/status", await accessJwt({ aud: OPS_AUD }))).status).toBe(403);
    expect((await call("/status", await asPerson(regular.user.email))).status).toBe(403);
    expect((await call("/status", await asPerson("nobody@example.com"))).status).toBe(403);
    expect((await call("/status", await asPerson(op.user.email.toUpperCase()))).status).toBe(200);
  });

  test("answers 404 until the ops Access app is configured", async () => {
    const op = await testing.signInOperator(env);
    const response = await app.request(
      "/api/ops/status",
      { headers: { "Cf-Access-Jwt-Assertion": await asPerson(op.user.email) } },
      { ...env, OPS_ACCESS_AUD: undefined },
    );
    expect(response.status).toBe(404);
  });

  test("reports status, finds workspaces and users, and lists integration problems", async () => {
    const op = await testing.signInOperator(env);
    const jwt = await asPerson(op.user.email);
    const { workspace } = await testing.createWorkspace(env, op.cookie, "Globex Ops", "globex-ops");

    const status = (await (await call("/status", jwt)).json()) as Record<string, unknown>;
    expect(status).toMatchObject({
      healthIssues: expect.any(Array),
      deadLetters: { last24h: 0 },
      routing: { relays: expect.any(Number) },
    });

    const found = (await (await call("/workspaces?q=globex", jwt)).json()) as {
      workspaces: { id: string; members: { userId: string; role: string }[] }[];
    };
    expect(found.workspaces).toEqual([
      expect.objectContaining({
        id: workspace.id,
        members: [expect.objectContaining({ userId: op.user.id, role: "owner" })],
      }),
    ]);
    expect((await call("/workspaces?q=g", jwt)).status).toBe(400);

    const users = (await (await call(`/users?q=${op.user.email}`, jwt)).json()) as {
      users: { id: string; role: string; workspaces: { id: string }[] }[];
    };
    expect(users.users).toEqual([
      expect.objectContaining({
        id: op.user.id,
        role: "operator",
        workspaces: [expect.objectContaining({ id: workspace.id })],
      }),
    ]);

    expect(await (await call("/integrations", jwt)).json()).toEqual({
      problems: expect.any(Array),
    });
    expect((await call("/routing?range=7d", jwt)).status).toBe(200);
    expect((await call("/routing?range=1y", jwt)).status).toBe(400);
  });

  test("traces a routed run by job or run id", async () => {
    const op = await testing.signInOperator(env);
    const jwt = await asPerson(op.user.email);
    const { workspace } = await testing.createWorkspace(env, op.cookie, "Trace Co", "trace-co");
    const installationId = (await env.DB.prepare(
      "select installation_id as id from workspace where id = ?",
    )
      .bind(workspace.id)
      .first<{ id: number }>())!.id;
    const now = Date.now();
    await env.DB.prepare(
      `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at)
       values (?, ?, 7, 'trace-co/app', 900, 1, ?, ?, ?, 'abc', 'completed', ?, ?, ?)`,
    )
      .bind(501, installationId, "pick", "relay", '["relayrunner"]', now, now, now)
      .run();
    await env.DB.prepare(
      `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at)
       values (?, ?, 7, 'trace-co/app', 900, 1, ?, ?, ?, 'abc', 'completed', ?, ?, ?)`,
    )
      .bind(502, installationId, "job", "test", '["ubuntu-latest"]', now + 1, now, now)
      .run();
    await env.DB.prepare(
      `insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, runner,
        skipped, not_in_order, machine, github, created_at)
       values (?, 7, 900, 1, 'github', 'ubuntu-latest', ?, '[]', '[]', '["ubuntu-latest"]', ?)`,
    )
      .bind(workspace.id, JSON.stringify([{ key: "machine", reason: "offline" }]), now)
      .run();

    const trace = (await (await call("/trace?job=502", jwt)).json()) as {
      runId: number;
      jobs: { id: number }[];
      decisions: { step: string; skipped: { key: string }[] }[];
    };
    expect(trace).toMatchObject({
      runId: 900,
      repository: "trace-co/app",
      workspaceId: workspace.id,
    });
    expect(trace.jobs.map((job) => job.id)).toEqual([501, 502]);
    expect(trace.decisions).toEqual([
      expect.objectContaining({ step: "github", skipped: [{ key: "machine", reason: "offline" }] }),
    ]);
    expect((await call("/trace?run=900", jwt)).status).toBe(200);
    expect((await call("/trace?job=1", jwt)).status).toBe(404);
    expect((await call("/trace", jwt)).status).toBe(400);
    expect((await call("/trace?job=1&run=2", jwt)).status).toBe(400);
  });

  test("builds the digest for a day without posting it", async () => {
    const op = await testing.signInOperator(env);
    const jwt = await asPerson(op.user.email);
    const daily = (await (await call("/digest?day=2026-12-01", jwt)).json()) as Record<
      string,
      string
    >;
    expect(daily).toMatchObject({
      kind: "daily",
      since: "2026-12-01T05:00:00.000Z",
      until: "2026-12-02T05:00:00.000Z",
      text: expect.stringContaining("Daily digest"),
    });
    const weekly = (await (await call("/digest?kind=weekly&day=2026-12-07", jwt)).json()) as Record<
      string,
      string
    >;
    expect(weekly).toMatchObject({
      since: "2026-12-01T05:00:00.000Z",
      until: "2026-12-08T05:00:00.000Z",
    });
    expect((await call("/digest?day=yesterday", jwt)).status).toBe(400);
  });
});
