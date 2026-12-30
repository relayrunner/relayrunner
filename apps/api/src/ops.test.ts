import { beforeAll, describe, expect, test, vi } from "vitest";
import { app } from "./app.ts";
import type { Env } from "./env.ts";
import * as testing from "./testing.ts";
import { recordPrimaryQueries } from "./testing-d1.ts";
import { agentFlows } from "./testing-agent.ts";
import { createDb, schema } from "./db/index.ts";
import { ensureWorkspace } from "./github/installations.ts";
import { archiveDeadLetter, getDeadLetter } from "./ingest/dead-letters.ts";
import { routingOrder, routingPaused } from "./operator/routing-pause.ts";
import { usageLimits } from "./routing/usage-limits.ts";
import { workspacePlan } from "./workspace-plan.ts";
import { balanceMicros } from "./balance.ts";
import { readLedger } from "./ledger.ts";
import { listFeedback } from "./operator/feedback-review.ts";
import { feedbackCursor } from "./operator/feedback-events.ts";
import type { WebhookMessage } from "@relayrunner/github-webhooks";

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
    await env.DB.prepare('update "user" set role = null where id = ?').bind(op.user.id).run();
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
      level: expect.stringMatching(/^(ok|warn|bad)$/),
      notChecked: [],
      problems: expect.any(Array),
      older: expect.any(Array),
      stuckJobs: { relays: expect.any(Number), jobs: expect.any(Number) },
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

  test("reads its heavy reports through a session, off the primary where D1 can", async () => {
    const op = await operator("Replica Ops", "replica-ops");
    const { d1, queries } = recordPrimaryQueries(env.DB);
    for (const path of ["/status", "/routing", "/digest?kind=weekly"]) {
      const headers = { authorization: `Bearer ${op.token}` };
      const response = await app.request(`/api/ops${path}`, { headers }, { ...env, DB: d1 });
      expect(response.status, path).toBe(200);
    }
    // The operator's role is still read from the primary.
    expect(queries).toContainEqual(expect.stringContaining('from "user"'));
    expect(
      queries.filter((query) => /\b(route_decision|workflow_job|job_timing)\b/.test(query)),
    ).toEqual([]);
  });

  test("refuses problem codes and limits that don't exist, and callers without a token", async () => {
    const op = await operator("Filter Co", "filter-co");
    expect(await json("/ops/problems?code=RUNNER_OFFLINE", op.token)).toEqual({
      problems: [],
      leftOut: 0,
    });
    expect((await call("/ops/problems?code=NOPE", op.token)).status).toBe(400);
    expect((await call("/ops/stuck-jobs?limit=0", op.token)).status).toBe(400);
    expect((await call("/ops/stuck-jobs", "nope")).status).toBe(401);
  });

  test("lists stuck relays with their workspace, and traces a run that never routed", async () => {
    const op = await operator("Stuck Co", "stuck-co");
    const db = createDb(env.DB);
    const now = Date.now();
    const relay = (id: number, minutesAgo: number) => ({
      id,
      installationId: op.workspace.installationId!,
      repositoryId: 8,
      repositoryFullName: "stuck-co/app",
      runId: 910,
      runAttempt: 1,
      kind: "pick" as const,
      name: "relay",
      labels: ["relayrunner"],
      headSha: "abc",
      status: "queued",
      githubCreatedAt: new Date(now - minutesAgo * 60_000),
    });
    // Real job ids don't fit in 32 bits.
    const [first, second, settled] = [90_000_000_001, 90_000_000_002, 90_000_000_003];
    const blocked = 90_000_000_005;
    await db
      .insert(schema.workflowJob)
      .values([
        relay(second, 20),
        relay(first, 90),
        relay(settled, 30),
        relay(90_000_000_004, 1),
        relay(blocked, 10),
      ]);
    const pickState = async (name: string) => {
      if (name === String(second)) throw new Error("overloaded");
      if (name === String(blocked)) return { state: "blocked", runners: 1 };
      return name === String(settled)
        ? { state: "settled", runners: 2 }
        : { state: "idle", runners: 5 };
    };
    const PICK_RUNNER = {
      getByName: (name: string) => ({ pickState: () => pickState(name) }),
    } as unknown as Env["PICK_RUNNER"];
    const read = async (path: string) => {
      const headers = { authorization: `Bearer ${op.token}` };
      const response = await app.request(`/api${path}`, { headers }, { ...env, PICK_RUNNER });
      expect(response.status).toBe(200);
      return response.json();
    };

    const workspace = { id: op.workspace.id, name: "Stuck Co" };
    expect(await read(`/ops/stuck-jobs?workspace=${op.workspace.id}`)).toMatchObject({
      relays: [
        { jobId: first, runId: 910, workspace, waitedMinutes: 90, state: "idle", runnersTried: 5 },
        { jobId: second, workspace, waitedMinutes: 20, state: "not_checked", runnersTried: null },
        { jobId: blocked, state: "blocked" },
      ],
      relaysLeftOut: 0,
      jobs: [],
    });
    expect(await read(`/ops/stuck-jobs?workspace=${op.workspace.id}&limit=1`)).toMatchObject({
      relays: [{ jobId: first }],
      relaysLeftOut: 2,
      relaysAtLeast: false,
    });
    expect(await read("/ops/stuck-jobs?workspace=other")).toMatchObject({ relays: [], jobs: [] });
    expect(await read("/ops/status")).toMatchObject({
      stuckJobs: { relays: 2, oldestRelayMinutes: 90, blockedRelays: 1 },
    });
    expect(await json(`/ops/trace?job=${first}`, op.token)).toMatchObject({
      workspaceId: op.workspace.id,
      decisions: [],
    });
  });

  test("status names a part it couldn't read instead of passing it as fine", async () => {
    const op = await operator("Partial Co", "partial-co");
    const DEAD_LETTERS = {
      list: async () => {
        throw new Error("R2 is down");
      },
    } as unknown as Env["DEAD_LETTERS"];
    const headers = { authorization: `Bearer ${op.token}` };
    const response = await app.request("/api/ops/status", { headers }, { ...env, DEAD_LETTERS });
    expect(response.status).toBe(200);
    const status = (await response.json()) as { level: string };
    expect(status).toMatchObject({ notChecked: ["deadLetters"], deadLetters: null });
    expect(status.level).not.toBe("ok");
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

function act(token: string, action: string, args: unknown, confirm?: string, on: Env = env) {
  return app.request(
    `/api/ops/actions/${action}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ args, confirm }),
    },
    on,
  );
}

/** Previews the action, then applies it with the preview's token. */
async function confirmAct(token: string, action: string, args: unknown, on: Env = env) {
  const preview = await act(token, action, args, undefined, on);
  expect(preview.status, await preview.clone().text()).toBe(200);
  const { confirm } = (await preview.json()) as { confirm: string };
  const applied = await act(token, action, args, confirm, on);
  expect(applied.status, await applied.clone().text()).toBe(200);
  return (await applied.json()) as { applied: string; result: unknown };
}

describe("ops actions", () => {
  test("preview first, apply only with that preview's token, and log what was applied", async () => {
    const op = await operator("Actions Co", "actions-co");
    const member = await testing.signIn(env);

    const preview = await act(op.token, "set_operator", { userId: member.user.id, operator: true });
    const body = (await preview.json()) as { preview: string; confirm: string };
    expect(body.preview).toContain("operator");
    const role = () =>
      env.DB.prepare('select role from "user" where id = ?').bind(member.user.id).first("role");
    expect(await role()).toBeNull();

    // The token only covers the action and the exact arguments it was given for.
    const forged = await act(
      op.token,
      "pause_routing",
      { workspaceId: op.workspace.id, paused: true },
      body.confirm,
    );
    expect(forged.status).toBe(409);

    const applied = await act(
      op.token,
      "set_operator",
      { userId: member.user.id, operator: true },
      body.confirm,
    );
    expect(applied.status).toBe(200);
    expect(await role()).toBe("operator");

    const log = await json<{ action: string; args: unknown; email: string }[]>(
      "/ops/audit",
      op.token,
    );
    expect(log[0]).toMatchObject({
      action: "set_operator",
      args: { operator: true, userId: member.user.id },
      email: op.user.email,
      status: "applied",
      before: { operator: false },
    });
  });

  test("saves the record before the change, and changes nothing when it can't", async () => {
    const op = await operator("Audit Co", "audit-co");
    const args = { workspaceId: op.workspace.id, paused: true, reason: "checking" };
    const db = createDb(env.DB);
    const preview = await act(op.token, "pause_routing", args);
    const { confirm } = (await preview.json()) as { confirm: string };

    const failingAt = (text: string) =>
      ({
        ...env,
        DB: new Proxy(env.DB, {
          get(d1, key) {
            const value = Reflect.get(d1, key) as unknown;
            if (key === "withSession") return undefined;
            if (key !== "prepare") return typeof value === "function" ? value.bind(d1) : value;
            return (query: string) => {
              if (query.startsWith(text)) throw new Error("the database is down");
              return d1.prepare(query);
            };
          },
        }),
      }) as Env;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const unsaved = await act(
      op.token,
      "pause_routing",
      args,
      confirm,
      failingAt('insert into "ops_audit"'),
    );
    expect(unsaved.status).toBe(500);
    expect(await routingPaused(db, op.workspace.id)).toBeNull();

    // The change hits an error that could have come after it was made: the record doesn't say failed.
    const failed = await act(
      op.token,
      "pause_routing",
      args,
      confirm,
      failingAt('insert into "workspace_routing_pause"'),
    );
    expect(failed.status).toBe(500);
    // It's applied, and only saving how it ended fails.
    const cutOff = await act(
      op.token,
      "pause_routing",
      args,
      confirm,
      failingAt('update "ops_audit"'),
    );
    quiet.mockRestore();
    expect(cutOff.status).toBe(200);
    await confirmAct(op.token, "pause_routing", { workspaceId: op.workspace.id, paused: false });

    const log = await json<{ status: string; before: unknown; error: string | null }[]>(
      "/ops/audit?limit=3",
      op.token,
    );
    expect(log).toHaveLength(3);
    expect(log).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "applied",
          before: { paused: true, reason: "checking" },
          error: null,
        }),
        expect.objectContaining({ status: "started", error: expect.stringContaining("down") }),
        expect.objectContaining({ status: "started", error: null }),
      ]),
    );
  });

  test("refuses to remove the caller's own operator role", async () => {
    const op = await operator("Self Co", "self-co");
    const response = await act(op.token, "set_operator", { userId: op.user.id, operator: false });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("CANNOT_DEMOTE_SELF");
  });

  test("pauses and resumes a workspace's routing", async () => {
    const op = await operator("Pause Co", "pause-co");
    const paused = () => routingPaused(createDb(env.DB), op.workspace.id);
    await confirmAct(op.token, "pause_routing", {
      workspaceId: op.workspace.id,
      paused: true,
      reason: "runaway retries",
    });
    expect(await paused()).toMatchObject({ operatorId: op.user.id, reason: "runaway retries" });
    // New picks walk only GitHub-hosted while it lasts.
    const walked = await routingOrder(createDb(env.DB), op.workspace.id, 1);
    expect(walked).toMatchObject({ order: { steps: [{ key: "github" }] }, paused: true });
    // Pausing twice says so instead of doing nothing.
    expect(
      (await act(op.token, "pause_routing", { workspaceId: op.workspace.id, paused: true })).status,
    ).toBe(400);
    await confirmAct(op.token, "pause_routing", { workspaceId: op.workspace.id, paused: false });
    expect(await paused()).toBeNull();
    expect(await routingOrder(createDb(env.DB), op.workspace.id, 1)).not.toHaveProperty("paused");
  });

  test("sets a workspace's plan, which sets its limits unless an operator set its own", async () => {
    const op = await operator("Plan Co", "plan-co");
    const db = createDb(env.DB);
    const id = op.workspace.id;
    expect(await workspacePlan(db, id)).toMatchObject({ plan: "free", endsAt: null });
    expect(await usageLimits(db, id)).toEqual({ minute: 600, day: 10_000, jobsPerMonth: null });

    await confirmAct(op.token, "set_plan", { workspaceId: id, plan: "paid", reason: "pilot" });
    expect((await workspacePlan(db, id)).plan).toBe("paid");
    expect(await usageLimits(db, id)).toEqual({
      minute: 600,
      day: 25_000,
      jobsPerMonth: null,
      daySoft: true,
    });

    // An operator's own limits win over the plan's, and defaults goes back to the plan's.
    const router = {
      ...env,
      ROUTER: { getByName: () => ({ usage: async () => undefined }) },
    } as unknown as Env;
    const own = { workspaceId: id, relaysPerMinute: 10, relaysPerDay: 20, jobsPerMonth: 30 };
    await confirmAct(op.token, "set_usage_limits", own, router);
    expect(await usageLimits(db, id)).toEqual({ minute: 10, day: 20, jobsPerMonth: 30 });
    await confirmAct(op.token, "set_usage_limits", { workspaceId: id, defaults: true }, router);
    expect(await usageLimits(db, id)).toEqual({
      minute: 600,
      day: 25_000,
      jobsPerMonth: null,
      daySoft: true,
    });

    // A trial ends on its own.
    const endsAt = new Date(Date.now() + 86_400_000).toISOString();
    await confirmAct(op.token, "set_plan", { workspaceId: id, plan: "paid", endsAt });
    expect((await workspacePlan(db, id, Date.now() + 2 * 86_400_000)).plan).toBe("free");
    const past = new Date(Date.now() - 1000).toISOString();
    expect(
      (await act(op.token, "set_plan", { workspaceId: id, plan: "paid", endsAt: past })).status,
    ).toBe(400);

    // The reason that marks a subscription's rows isn't an operator's to use.
    expect(
      (await act(op.token, "set_plan", { workspaceId: id, plan: "paid", reason: "stripe" })).status,
    ).toBe(400);

    await confirmAct(op.token, "set_plan", { workspaceId: id, plan: "free" });
    expect(await workspacePlan(db, id)).toMatchObject({ plan: "free", endsAt: null });
  });

  test("grants balance credit once per confirmed preview, shown as credit from RelayRunner", async () => {
    const op = await operator("Grant Co", "grant-co");
    const db = createDb(env.DB);
    const args = { workspaceId: op.workspace.id, amountUsd: 25, reason: "fund the test workload" };

    const preview = await act(op.token, "grant_credit", args);
    const body = (await preview.json()) as { preview: string; confirm: string };
    expect(body.preview).toContain("$0.00 → $25.00");
    expect(await balanceMicros(db, op.workspace.id)).toBe(0);

    expect((await act(op.token, "grant_credit", args, body.confirm)).status).toBe(200);
    // Confirming the same preview again grants nothing more.
    expect((await act(op.token, "grant_credit", args, body.confirm)).status).toBe(400);
    // Nor does the same token spelled another way that decodes to the same bytes.
    for (const respelled of [`${body.confirm}=`, ` ${body.confirm}`])
      expect((await act(op.token, "grant_credit", args, respelled)).status).toBe(409);
    expect(await balanceMicros(db, op.workspace.id)).toBe(25_000_000);

    const row = await env.DB.prepare(
      "select source, created_by from balance_credit where workspace_id = ?",
    )
      .bind(op.workspace.id)
      .first();
    expect(row).toEqual({ source: "grant", created_by: op.user.id });
    const ledger = await readLedger(db, op.workspace.id, null);
    expect(ledger.entries[0]).toMatchObject({
      kind: "top-up",
      granted: true,
      auto: false,
      createdBy: null,
    });

    // Whole cents, above zero, at most $500, with a reason.
    for (const bad of [
      { ...args, amountUsd: 0.005 },
      { ...args, amountUsd: 1e-9 },
      { ...args, amountUsd: -1 },
      { ...args, amountUsd: 501 },
      { ...args, reason: " " },
    ])
      expect((await act(op.token, "grant_credit", bad)).status).toBe(400);
    expect(
      (await act(op.token, "grant_credit", { ...args, workspaceId: "no-such-workspace" })).status,
    ).toBe(404);
  });

  test("reads as free before the plan table's migration has run", async () => {
    const before = await testing.createTestEnv({ before: "20261210173000" });
    const db = createDb(before.DB);
    expect(await workspacePlan(db, "any")).toMatchObject({ plan: "free", endsAt: null });
    expect(await usageLimits(db, "any")).toEqual({ minute: 600, day: 10_000, jobsPerMonth: null });
  });

  test("reads as not paused before the pause table's migration has run", async () => {
    const before = await testing.createTestEnv({ before: "20261207214640" });
    expect(await routingPaused(createDb(before.DB), "any")).toBeNull();
  });

  test("replays and discards webhook dead letters", async () => {
    const op = await operator("Letters Co", "letters-co");
    const sent: unknown[] = [];
    const queueEnv = {
      ...env,
      WEBHOOK_QUEUE: { send: async (body: unknown) => void sent.push(body) },
    } as unknown as Env;
    const message = {
      event: "repository",
      deliveryId: "ops-1",
      action: "renamed",
      installationId: 7,
      receivedAt: "2026-11-04T00:00:00Z",
      repository: { id: 1, fullName: "acme/app", private: false },
    } as WebhookMessage;
    const a = await archiveDeadLetter(env.DEAD_LETTERS, message, 7);
    const b = await archiveDeadLetter(env.DEAD_LETTERS, { ...message, deliveryId: "ops-2" }, 7);
    const page = await json<{ deadLetters: { id: string }[] }>("/ops/dead-letters", op.token);
    expect(page.deadLetters.map((letter) => letter.id)).toEqual(
      expect.arrayContaining([a.id, b.id]),
    );

    const { applied } = await confirmAct(op.token, "replay_dead_letter", { id: a.id }, queueEnv);
    expect(applied).toContain("acme/app");
    expect(sent).toHaveLength(1);

    await confirmAct(op.token, "discard_dead_letter", { id: b.id });
    expect(await getDeadLetter(env.DEAD_LETTERS, b.id)).toBeNull();
    expect((await act(op.token, "discard_dead_letter", { id: b.id })).status).toBe(404);
  });

  test("queues a signals refresh for an installation", async () => {
    const op = await operator("Tasks Co", "tasks-co");
    const response = await act(op.token, "rerun_install_task", {
      kind: "signals",
      installationId: 987654,
    });
    expect(response.status).toBe(404);
    expect((await act(op.token, "no_such_action", {})).status).toBe(404);
  });

  test("deletes the rest of an installation only once its workspace is gone", async () => {
    const op = await operator("Forget Co", "forget-co");
    const db = createDb(env.DB);
    const installationId = 987_655;
    await db.insert(schema.githubInstallation).values({
      id: installationId,
      accountId: installationId,
      accountLogin: "forget-me",
      accountType: "Organization",
    });
    const task = { kind: "forget-installation", installationId };
    const preview = await act(op.token, "rerun_install_task", task);
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain("forget-me");
    await ensureWorkspace(db, installationId);
    expect((await act(op.token, "rerun_install_task", task)).status).toBe(400);
  });
});

describe("ops feedback", () => {
  async function addFeedback(
    id: string,
    {
      userId,
      workspaceId,
      source = "dashboard",
      at,
    }: {
      userId: string;
      workspaceId?: string;
      source?: string;
      at: number;
    },
  ) {
    await env.DB.prepare(
      `insert into feedback (id, user_id, workspace_id, category, summary, source, created_at)
       values (?, ?, ?, 'idea', ?, ?, ?)`,
    )
      .bind(id, userId, workspaceId ?? null, `summary ${id}`, source, at)
      .run();
  }

  test("lists feedback with filters, and marks it addressed for our own records", async () => {
    const op = await operator("Feedback Co", "feedback-co");
    const person = await testing.signIn(env);
    const t = Date.parse("2026-12-10T12:00:00Z");
    await addFeedback("fb-1", { userId: person.user.id, workspaceId: op.workspace.id, at: t });
    await addFeedback("fb-2", { userId: person.user.id, source: "agent", at: t + 1000 });
    await addFeedback("fb-op", { userId: op.user.id, at: t + 2000 });

    type List = { feedback: { id: string; status: string; note: string | null }[] };
    const ids = (list: List) => list.feedback.map((row) => row.id);
    const since = "since=2026-12-10T00:00:00Z";
    expect(ids(await json<List>(`/ops/feedback?${since}`, op.token))).toEqual(["fb-2", "fb-1"]);
    expect(ids(await json<List>(`/ops/feedback?${since}&operators=true`, op.token))).toEqual([
      "fb-op",
      "fb-2",
      "fb-1",
    ]);
    expect(ids(await json<List>(`/ops/feedback?${since}&source=agent`, op.token))).toEqual([
      "fb-2",
    ]);
    expect(
      ids(await json<List>(`/ops/feedback?${since}&workspace=${op.workspace.id}`, op.token)),
    ).toEqual(["fb-1"]);
    expect((await call("/ops/feedback?status=done", op.token)).status).toBe(400);

    const { applied } = await confirmAct(op.token, "set_feedback_status", {
      ids: ["fb-1"],
      status: "addressed",
      note: "fixed in a release",
    });
    expect(applied).toContain("the sender isn't told");
    const addressed = await json<List>(`/ops/feedback?${since}&status=addressed`, op.token);
    expect(addressed.feedback).toEqual([
      expect.objectContaining({ id: "fb-1", status: "addressed", note: "fixed in a release" }),
    ]);
    expect(ids(await json<List>(`/ops/feedback?${since}&status=open`, op.token))).toEqual(["fb-2"]);

    // Marking it again updates the same record.
    await confirmAct(op.token, "set_feedback_status", { ids: ["fb-1"], status: "wont_fix" });
    const again = await json<List>(`/ops/feedback?${since}&status=wont_fix`, op.token);
    expect(again.feedback).toEqual([expect.objectContaining({ id: "fb-1", note: null })]);

    // Open again drops the record.
    await confirmAct(op.token, "set_feedback_status", { ids: ["fb-1"], status: "open" });
    expect(ids(await json<List>(`/ops/feedback?${since}&status=open`, op.token))).toEqual([
      "fb-2",
      "fb-1",
    ]);

    expect(
      (await act(op.token, "set_feedback_status", { ids: ["nope"], status: "addressed" })).status,
    ).toBe(404);
  });

  test("emails the person who sent feedback once, after the preview shows the whole email", async () => {
    const op = await operator("Reply Co", "reply-co");
    const person = await testing.signIn(env);
    await addFeedback("fb-reply", { userId: person.user.id, at: Date.now() });
    await env.DB.prepare(
      `insert into feedback (id, category, summary, source, created_at)
       values ('fb-anon', 'crash', 'crashed', 'machine', ?)`,
    )
      .bind(Date.now())
      .run();
    const send = vi.fn(async (_message: unknown) => ({ messageId: "m" }));
    const mail = {
      ...env,
      FEEDBACK_EMAIL: "feedback@example.com",
      EMAIL: { send } as unknown as SendEmail,
    } as Env;
    const args = { id: "fb-reply", message: "Thanks, this is fixed now.\nLet us know." };

    const preview = await act(op.token, "email_feedback_sender", args, undefined, mail);
    const { preview: text } = (await preview.json()) as { preview: string };
    expect(text).toContain(person.user.email);
    expect(text).toContain("replies going to feedback@example.com");
    expect(text).toContain("Thanks, this is fixed now.\nLet us know.");
    expect(send).not.toHaveBeenCalled();

    const { result } = await confirmAct(op.token, "email_feedback_sender", args, mail);
    expect(result).toEqual({ emailed: "fb-reply" });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({
      to: person.user.email,
      replyTo: "feedback@example.com",
      subject: "About your RelayRunner feedback: summary fb-reply",
    });

    // The same email again is refused; a different one says we wrote before.
    expect((await act(op.token, "email_feedback_sender", args, undefined, mail)).status).toBe(400);
    const followUp = await act(
      op.token,
      "email_feedback_sender",
      { ...args, message: "One more thing." },
      undefined,
      mail,
    );
    expect(((await followUp.json()) as { preview: string }).preview).toContain(
      "We emailed them about it once before",
    );

    // An operator can have replies come to another address.
    const own = await act(
      op.token,
      "email_feedback_sender",
      { ...args, message: "Write to me directly.", replyTo: "me@example.com" },
      undefined,
      mail,
    );
    expect(((await own.json()) as { preview: string }).preview).toContain(
      "replies going to me@example.com",
    );
    expect(
      (
        await act(
          op.token,
          "email_feedback_sender",
          { ...args, replyTo: "not an address" },
          undefined,
          mail,
        )
      ).status,
    ).toBe(400);

    // Anonymous crash reports have no address, and a send that fails isn't recorded as sent.
    const anon = { id: "fb-anon", message: "Hi" };
    expect((await act(op.token, "email_feedback_sender", anon, undefined, mail)).status).toBe(400);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = { ...mail, EMAIL: { send: async () => Promise.reject(new Error("down")) } };
    const other = { id: "fb-reply", message: "Third try." };
    const first = await act(op.token, "email_feedback_sender", other, undefined, failing as Env);
    const { confirm } = (await first.json()) as { confirm: string };
    const failed = await act(op.token, "email_feedback_sender", other, confirm, failing as Env);
    error.mockRestore();
    expect(failed.status).toBe(502);
    const sends = await env.DB.prepare(
      "select count(*) as n from ops_audit where action = 'email_feedback_sender' and status = 'applied'",
    ).first<{ n: number }>();
    expect(sends?.n).toBe(1);
    // The failed one can be tried again, and isn't counted as an email they got.
    const retry = await act(op.token, "email_feedback_sender", other, undefined, mail);
    expect(((await retry.json()) as { preview: string }).preview).toContain("once before");
    await confirmAct(op.token, "email_feedback_sender", other, mail);
    expect((await act(op.token, "email_feedback_sender", other, undefined, mail)).status).toBe(400);
  });

  test("serves new feedback after a cursor, oldest first, without operators'", async () => {
    const op = await operator("Events Co", "events-co");
    const person = await testing.signIn(env);
    type Page = {
      events: { id: string; summary: string; workspace: { name: string } | null }[];
      cursor: string;
      truncated: boolean;
      hasMore: boolean;
    };
    const page = (query: string) => json<Page>(`/ops/feedback/events?${query}`, op.token);
    const start = await page("");
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false });

    const t = Date.parse("2030-01-01T00:00:00Z");
    await addFeedback("ev-1", { userId: person.user.id, workspaceId: op.workspace.id, at: t });
    await addFeedback("ev-op", { userId: op.user.id, at: t + 1000 });
    await addFeedback("ev-2", { userId: person.user.id, source: "agent", at: t + 2000 });

    const all = await page(`after=${start.cursor}`);
    expect(all.events.map((event) => event.id)).toEqual(["ev-1", "ev-2"]);
    expect(all.events[0]).toMatchObject({
      summary: "summary ev-1",
      workspace: { name: "Events Co" },
    });
    expect(all.hasMore).toBe(false);
    expect((await page(`after=${all.cursor}`)).events).toEqual([]);

    const first = await page(`after=${start.cursor}&limit=1`);
    expect(first.events.map((event) => event.id)).toEqual(["ev-1"]);
    expect(first.hasMore).toBe(true);
    // The operator's feedback is skipped.
    const second = await page(`after=${first.cursor}&limit=1`);
    expect(second.events.map((event) => event.id)).toEqual(["ev-2"]);
    expect(second.hasMore).toBe(false);
    expect((await page(`after=${start.cursor}&source=agent`)).events.map((e) => e.id)).toEqual([
      "ev-2",
    ]);

    // A cursor older than max_age_ms starts later, and says so.
    const old = await page(`after=${feedbackCursor({ at: 0, id: "" })}&max_age_ms=60000`);
    expect(old.truncated).toBe(true);
    expect((await call("/ops/feedback/events?after=nope", op.token)).status).toBe(400);
  });

  test("reads feedback as open before the feedback_review migration", async () => {
    const before = await testing.createTestEnv({ before: "20261211140000_feedback_review.sql" });
    const person = await testing.signIn(before);
    await before.DB.prepare(
      `insert into feedback (id, user_id, category, summary, source, created_at)
       values ('old', ?, 'bug', 'old', 'dashboard', ?)`,
    )
      .bind(person.user.id, Date.now())
      .run();
    const db = createDb(before.DB);
    expect(
      (await listFeedback(before, db, { operators: false, limit: 10 }, async () => null)).feedback,
    ).toEqual([expect.objectContaining({ id: "old", status: "open", note: null })]);
    const addressed = { status: "addressed" as const, operators: false, limit: 10 };
    expect((await listFeedback(before, db, addressed, async () => null)).feedback).toEqual([]);
  });
});
