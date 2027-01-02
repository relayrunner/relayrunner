import { beforeAll, describe, expect, test, vi } from "vitest";
import { app } from "./app.ts";
import type { Env } from "./env.ts";
import { log } from "./log.ts";
import * as testing from "./testing.ts";
import { recordPrimaryQueries } from "./testing-d1.ts";
import { accessEnv, accessJwt } from "./testing-access.ts";

let env: Env;

beforeAll(async () => {
  env = { ...(await testing.createTestEnv()), ...accessEnv };
});

async function call(path: string, cookie: string, init: RequestInit = {}, jwt = true, on = env) {
  const headers = new Headers(init.headers);
  headers.set("cookie", cookie);
  if (jwt) headers.set("Cf-Access-Jwt-Assertion", await accessJwt());
  if (init.body) headers.set("content-type", "application/json");
  return app.request(`/api/admin${path}`, { ...init, headers }, on);
}

const operator = () => testing.signInOperator(env);

const setRole = (cookie: string, id: string, role: string | null) =>
  call(`/users/${id}`, cookie, { method: "PATCH", body: JSON.stringify({ role }) });

describe("/api/admin", () => {
  test("needs an Access JWT and an operator session", async () => {
    const regular = await testing.signIn(env);
    const op = await operator();
    expect((await call("/users", op.cookie, {}, false)).status).toBe(403);
    expect((await call("/users", "")).status).toBe(401);
    expect((await call("/users", regular.cookie)).status).toBe(403);
    expect((await call("/users", op.cookie)).status).toBe(200);
  });

  test("reports routing health over 24 hours or 7 days", async () => {
    const op = await operator();
    const day = (await (await call("/routing", op.cookie)).json()) as {
      range: string;
      buckets: unknown[];
    };
    expect(day).toMatchObject({ range: "24h" });
    expect(day.buckets).toHaveLength(24);
    const week = (await (await call("/routing?range=7d", op.cookie)).json()) as {
      buckets: unknown[];
    };
    expect(week.buckets).toHaveLength(28);
    expect((await call("/routing?range=toString", op.cookie)).status).toBe(400);
  });

  test("reads reports through a session, and the lists operators change from the primary", async () => {
    const op = await operator();
    const { workspace } = await testing.createWorkspace(env, op.cookie, "Hooli", "hooli-replica");
    const { d1, queries } = recordPrimaryQueries(env.DB);
    const jobTables = /\b(route_decision|workflow_job|job_count|job_timing)\b/;
    const primary = { ...env, DB: d1 };
    for (const path of [
      "/routing",
      "/workspaces/routed",
      `/workspaces/${workspace.id}/jobs`,
      "/jobs",
    ])
      expect((await call(path, op.cookie, {}, true, primary)).status, path).toBe(200);
    expect(queries.filter((query) => jobTables.test(query))).toEqual([]);

    expect((await call("/users", op.cookie, {}, true, primary)).status).toBe(200);
    expect(queries).toContainEqual(expect.stringMatching(/from "user" left join/));
  });

  test("reads a workspace's Overview from D1, whatever flags are on", async () => {
    const op = await operator();
    const { workspace } = await testing.createWorkspace(env, op.cookie, "Hooli", "hooli-overview");
    // Nothing answers here, so asking Postgres would log that the report fell back.
    const HISTORY = { connectionString: "postgres://postgres@127.0.0.1:1/postgres" };
    const on = { ...env, FLAGS_ALL_ON: "on", HISTORY } as unknown as Env;
    const warn = vi.spyOn(log, "warn");
    const res = await call(`/workspaces/${workspace.id}/overview`, op.cookie, {}, true, on);
    expect(res.status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  test("shows a workspace's routers, with the default and the repos on each", async () => {
    const op = await operator();
    const { workspace } = await testing.createWorkspace(env, op.cookie, "Routers", "routers");
    const routers = async () =>
      (
        (await (await call(`/workspaces/${workspace.id}`, op.cookie)).json()) as {
          routers: unknown;
        }
      ).routers;
    expect(await routers()).toEqual([
      {
        name: "standard",
        isDefault: true,
        saved: false,
        repositories: [],
        steps: [{ key: "machine" }, { key: "github" }],
      },
    ]);

    const steps = [
      { key: "depot", spendLimit: { usd: 50 } },
      { key: "github", skipped: true },
    ];
    await env.DB.batch([
      env.DB.prepare(
        "insert into router_config (workspace_id, name, runner_order, updated_at) values (?, 'lite', ?, 0)",
      ).bind(workspace.id, JSON.stringify({ steps })),
      env.DB.prepare(
        "insert into workspace_router (workspace_id, default_router, first_name) values (?, 'lite', 'main')",
      ).bind(workspace.id),
      env.DB.prepare(
        "insert into repo_router (workspace_id, repository_id, repository, router) values (?, 7, 'acme/site', 'lite')",
      ).bind(workspace.id),
    ]);
    expect(await routers()).toEqual([
      expect.objectContaining({ name: "main", isDefault: false, saved: false, repositories: [] }),
      { name: "lite", isDefault: true, saved: true, repositories: ["acme/site"], steps },
    ]);
  });

  test("shows one workspace: members, machines, jobs over time", async () => {
    const op = await operator();
    const { workspace } = await testing.createWorkspace(env, op.cookie, "Hooli", "hooli-detail");
    const now = Date.now();
    await env.DB.prepare(
      "insert into machine (id, user_id, name, os, arch, cpu_cores, created_at, updated_at) values ('detail-m', ?1, 'ada-mbp', 'macos', 'arm64', 16, ?2, ?2)",
    )
      .bind(op.user.id, now)
      .run();
    await env.DB.prepare(
      "insert into machine_workspace (machine_id, workspace_id, created_at) values ('detail-m', ?1, ?2)",
    )
      .bind(workspace.id, now)
      .run();
    const insert = env.DB.prepare(
      "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, skipped, not_in_order, machine, github, created_at) values (?1, 1, ?2, 1, ?3, ?4, '[]', '[]', '[]', '[]', ?5)",
    );
    await env.DB.batch([
      insert.bind(workspace.id, 1, "a", "machine", now - 60_000),
      insert.bind(workspace.id, 1, "b", "github", now - 2 * 3_600_000),
      insert.bind(workspace.id, 2, "c", null, now - 60_000),
      // Outside the 24-hour window.
      insert.bind(workspace.id, 3, "d", null, now - 2 * 86_400_000),
    ]);

    const links = env.MACHINE_LINK;
    env.MACHINE_LINK = {
      getByName: () => ({ status: async () => ({ online: true }) }),
    } as unknown as Env["MACHINE_LINK"];
    const res = await call(`/workspaces/${workspace.id}`, op.cookie);
    env.MACHINE_LINK = links;
    const detail = (await res.json()) as {
      name: string;
      members: { userId: string; role: string }[];
      machines: { id: string; owner: string; cpus: number; online: boolean; jobs7d: number }[];
    };
    expect(detail.name).toBe("Hooli");
    expect(detail.members).toEqual([
      expect.objectContaining({ userId: op.user.id, role: "owner" }),
    ]);
    expect(detail.machines).toEqual([
      expect.objectContaining({
        id: "detail-m",
        owner: op.user.name,
        cpus: 16,
        online: true,
        jobs7d: 0,
      }),
    ]);

    const day = (await (
      await call(`/workspaces/${workspace.id}/jobs?range=24h`, op.cookie)
    ).json()) as { buckets: unknown[]; totals: { routed: number; notRouted: number } };
    expect(day.totals).toEqual({ routed: 2, notRouted: 1 });
    expect(day.buckets.length).toBeGreaterThanOrEqual(24);
    const week = (await (await call(`/workspaces/${workspace.id}/jobs`, op.cookie)).json()) as {
      range: string;
      totals: { notRouted: number };
    };
    expect(week).toMatchObject({ range: "7d", totals: { notRouted: 2 } });
    expect(
      (await call(`/workspaces/${workspace.id}/jobs?range=7d`, op.cookie, {}, false)).status,
    ).toBe(403);
    expect((await call(`/workspaces/${workspace.id}/jobs?range=1y`, op.cookie)).status).toBe(400);
    expect((await call("/workspaces/nope", op.cookie)).status).toBe(404);
    expect((await call("/workspaces/nope/rate-limit", op.cookie)).status).toBe(404);
    expect((await call("/workspaces/nope/plan", op.cookie)).status).toBe(404);
  });

  test("counts each workspace's relay jobs in a range from route_decision", async () => {
    const op = await operator();
    const { workspace } = await testing.createWorkspace(
      env,
      op.cookie,
      "Initech",
      "initech-routed",
    );
    const now = Date.now();
    const insert = env.DB.prepare(
      "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, skipped, not_in_order, machine, github, created_at) values (?1, 2, ?2, 1, ?3, ?4, '[]', '[]', '[]', '[]', ?5)",
    );
    await env.DB.batch([
      insert.bind(workspace.id, 1, "a", "machine", now - 60_000),
      insert.bind(workspace.id, 1, "b", "machine", now - 60_000),
      insert.bind(workspace.id, 2, "c", "blacksmith", now - 3 * 86_400_000),
      insert.bind(workspace.id, 3, "d", null, now - 60_000),
      // Outside 7 days, inside 30.
      insert.bind(workspace.id, 4, "e", "github", now - 10 * 86_400_000),
    ]);
    type Routed = { range: string; workspaces: Record<string, unknown> };
    const week = (await (await call("/workspaces/routed", op.cookie)).json()) as Routed;
    expect(week.range).toBe("7d");
    expect(week.workspaces[workspace.id]).toEqual({ routed: 3, machine: 2, notRouted: 1 });
    const day = (await (await call("/workspaces/routed?range=24h", op.cookie)).json()) as Routed;
    expect(day.workspaces[workspace.id]).toEqual({ routed: 2, machine: 2, notRouted: 1 });
    const month = (await (await call("/workspaces/routed?range=30d", op.cookie)).json()) as Routed;
    expect(month.workspaces[workspace.id]).toEqual({ routed: 4, machine: 2, notRouted: 1 });
    expect((await call("/workspaces/routed?range=1y", op.cookie)).status).toBe(400);
  });

  test("lists users and workspaces", async () => {
    const op = await operator();
    const { workspace } = await testing.createWorkspace(env, op.cookie, "Initech", "initech");

    const users = (await (await call("/users", op.cookie)).json()) as {
      users: { id: string; role: string | null; workspaces: number }[];
    };
    expect(users.users.find((user) => user.id === op.user.id)).toMatchObject({
      role: "operator",
      workspaces: 1,
    });

    const workspaces = (await (await call("/workspaces", op.cookie)).json()) as {
      workspaces: { id: string; members: { userId: string; role: string }[] }[];
    };
    expect(workspaces.workspaces.find((w) => w.id === workspace.id)?.members).toEqual([
      expect.objectContaining({ userId: op.user.id, role: "owner" }),
    ]);
  });

  test("marks operators' own workspaces and reports each one's setup", async () => {
    const op = await operator();
    const ours = await testing.createWorkspace(env, op.cookie, "Ours", "ours-adoption");
    const customer = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(
      env,
      customer.cookie,
      "Acme",
      "acme-adoption",
    );
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    await env.DB.batch([
      env.DB.prepare(
        "insert into activity_event (workspace_id, type, data, occurred_at) values (?, 'machine.enrolled', '{}', ?)",
      ).bind(workspace.id, now - 3 * hour),
      env.DB.prepare(
        `insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, skipped,
          not_in_order, machine, github, created_at) values (?, 1, 1, 1, 'machine', '[]', '[]', '[]', '[]', ?)`,
      ).bind(workspace.id, now - 2 * hour),
    ]);

    const { workspaces } = (await (await call("/workspaces", op.cookie)).json()) as {
      workspaces: {
        id: string;
        internal: boolean;
        setup: Record<string, string | null>;
      }[];
    };
    expect(workspaces.find((w) => w.id === ours.workspace.id)).toMatchObject({
      internal: true,
      setup: { machineAt: null, firstMachineJobAt: null },
    });
    const acme = workspaces.find((w) => w.id === workspace.id)!;
    expect(acme).toMatchObject({
      internal: false,
      setup: {
        machineAt: new Date(now - 3 * hour).toISOString(),
        firstMachineJobAt: new Date(now - 2 * hour).toISOString(),
      },
    });
    expect(acme.setup.signedUpAt).toEqual(expect.any(String));
    expect(acme.setup.installedAt).toEqual(expect.any(String));
  });

  test("grants and revokes operator, but never the caller's own", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const op = await operator();
    const other = await testing.signIn(env);

    expect((await setRole(op.cookie, other.user.id, "operator")).status).toBe(200);
    const row = await env.DB.prepare('select role from "user" where id = ?')
      .bind(other.user.id)
      .first<{ role: string | null }>();
    expect(row?.role).toBe("operator");
    expect((await setRole(op.cookie, other.user.id, null)).status).toBe(200);

    expect((await setRole(op.cookie, op.user.id, null)).status).toBe(400);
    expect((await setRole(op.cookie, other.user.id, "owner")).status).toBe(400);
    expect((await setRole(op.cookie, "missing", "operator")).status).toBe(404);
  });

  test("grants balance credit from the workspace page, previewing first", async () => {
    const op = await operator();
    const { workspace } = await testing.createWorkspace(env, op.cookie, "Pied", "pied-grant");
    const grant = (body: unknown) =>
      call(`/workspaces/${workspace.id}/credits`, op.cookie, {
        method: "POST",
        body: JSON.stringify(body),
      });
    const args = { amountUsd: 12.5, reason: "bad run on our side" };
    const preview = (await (await grant(args)).json()) as { preview: string; confirm: string };
    expect(preview.preview).toContain("$12.50");
    expect((await grant({ ...args, amountUsd: 13, confirm: preview.confirm })).status).toBe(409);
    expect((await grant({ ...args, confirm: preview.confirm })).status).toBe(200);

    const balance = await call(`/workspaces/${workspace.id}/balance`, op.cookie);
    expect(await balance.json()).toMatchObject({
      balanceMicros: 12_500_000,
      credits: [{ amountMicros: 12_500_000, source: "grant", by: op.user.name }],
    });
    expect((await call("/workspaces/missing/balance", op.cookie)).status).toBe(404);
  });
});
