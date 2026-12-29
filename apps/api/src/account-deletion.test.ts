import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { DELETED_ACCOUNT_NAME } from "./operator/admin-delete.ts";
import type { Env } from "./env.ts";
import * as testing from "./testing.ts";

// Uninstalling the App needs its private key; record the call instead.
const deleteInstallation = vi.hoisted(() => vi.fn(async (_env: unknown, _id: number) => {}));
vi.mock("./github/github-app.ts", async (original) => ({
  ...(await original<typeof import("./github/github-app.ts")>()),
  deleteInstallation,
}));

let env: Env;
const purge = vi.fn(async () => {});

beforeAll(async () => {
  env = await testing.createTestEnv();
  // Durable Objects, which the test env leaves out.
  env.MACHINE_LINK = { getByName: () => ({ purge }) } as unknown as Env["MACHINE_LINK"];
  env.ROUTER = { getByName: () => ({ purge }) } as unknown as Env["ROUTER"];
});

afterEach(() => {
  vi.unstubAllGlobals();
  deleteInstallation.mockClear();
  purge.mockClear();
});

const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>("n")) ?? 0;

// A person with their own account's workspace, an org workspace shared with a teammate, an org
// workspace nobody else signed in to (where they're owner), a connected machine and a
// member.joined event naming them in the shared org's Activity.
async function setUp() {
  const me = await testing.signIn(env);
  const personal = await testing.createWorkspace(env, me.cookie, "Me", `me-${me.githubId}`);
  await env.DB.prepare(
    "update github_installation set account_type = 'User', account_id = ? where id = ?",
  )
    .bind(me.githubId, personal.workspace.installationId)
    .run();
  const org = await testing.createWorkspace(env, personal.cookie, "Org", `org-${me.githubId}`);
  const teammate = await testing.joinWorkspace(env, org.workspace.id, "member");
  const solo = await testing.createWorkspace(env, org.cookie, "Solo", `solo-${me.githubId}`);
  const machineId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "insert into machine (id, user_id, name, token_hash, created_at, updated_at) values (?, ?, 'laptop', ?, ?, ?)",
    ).bind(machineId, me.user.id, crypto.randomUUID(), Date.now(), Date.now()),
    env.DB.prepare(
      "insert into activity_event (workspace_id, type, actor_user_id, data, occurred_at) values (?, 'member.joined', ?, ?, ?)",
    ).bind(
      org.workspace.id,
      me.user.id,
      JSON.stringify({ name: me.user.name, email: me.user.email, role: "owner" }),
      Date.now(),
    ),
  ]);
  return {
    me,
    cookie: solo.cookie,
    personal: personal.workspace,
    org: org.workspace,
    solo: solo.workspace,
    teammate,
  };
}

describe("GET /api/me/deletion", () => {
  test("sorts workspaces into deleted, last-member and kept, and counts machines", async () => {
    const { cookie, personal, org, solo } = await setUp();
    const response = await testing.call(env, "/me/deletion", cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      deleted: [{ id: personal.id, name: "Me" }],
      lastMember: [{ id: solo.id, name: "Solo", canDelete: true }],
      kept: [{ id: org.id, name: "Org" }],
      renewing: [],
      machines: 1,
    });
  });
});

describe("DELETE /api/me", () => {
  test("needs a signed-in user and the confirm flag", async () => {
    expect((await testing.call(env, "/me", "", { confirm: true }, "DELETE")).status).toBe(401);
    const { me } = await setUp();
    const unconfirmed = await testing.call(env, "/me", me.cookie, {}, "DELETE");
    expect(unconfirmed.status).toBe(400);
    expect(await count('select count(*) as n from "user" where id = ?', me.user.id)).toBe(1);
  });

  test("deletes the user, their own and chosen workspaces and machines, and leaves the org's", async () => {
    const { me, cookie, personal, org, solo, teammate } = await setUp();
    const github = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", github);

    const response = await testing.call(
      env,
      "/me",
      cookie,
      { confirm: true, deleteWorkspaces: [solo.id] },
      "DELETE",
    );
    expect(response.status).toBe(200);
    // The session cookie is cleared in this browser.
    expect(response.headers.getSetCookie().join("\n")).toMatch(/session_token=;/);

    expect(await count('select count(*) as n from "user" where id = ?', me.user.id)).toBe(0);
    for (const table of ["session", "account", "workspace_member", "machine"])
      expect(await count(`select count(*) as n from ${table} where user_id = ?`, me.user.id)).toBe(
        0,
      );
    for (const workspace of [personal, solo])
      expect(await count("select count(*) as n from workspace where id = ?", workspace.id)).toBe(0);
    expect(deleteInstallation.mock.calls.map(([, id]) => id).sort()).toEqual(
      [personal.installationId, solo.installationId].sort(),
    );
    expect(purge).toHaveBeenCalled();

    // The org workspace stays for the teammate, and its Activity no longer names them.
    expect(await count("select count(*) as n from workspace where id = ?", org.id)).toBe(1);
    expect(
      await count(
        "select count(*) as n from workspace_member where workspace_id = ? and user_id = ?",
        org.id,
        teammate.user.id,
      ),
    ).toBe(1);
    const event = await env.DB.prepare(
      "select actor_user_id, data from activity_event where workspace_id = ? and type = 'member.joined'",
    )
      .bind(org.id)
      .first<{ actor_user_id: string | null; data: string }>();
    expect(event?.actor_user_id).toBeNull();
    expect(JSON.parse(event!.data)).toEqual({
      name: DELETED_ACCOUNT_NAME,
      email: "",
      role: "owner",
    });

    // The GitHub sign-in's grant is revoked with the user's token.
    expect(github).toHaveBeenCalledWith(
      "https://api.github.com/applications/id/grant",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ access_token: me.githubToken }),
      }),
    );

    expect((await testing.call(env, "/me", me.cookie)).status).toBe(401);
  });

  test("keeps a last-member workspace they didn't choose to delete", async () => {
    const { cookie, solo } = await setUp();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    expect((await testing.call(env, "/me", cookie, { confirm: true }, "DELETE")).status).toBe(200);
    expect(await count("select count(*) as n from workspace where id = ?", solo.id)).toBe(1);
    expect(deleteInstallation).not.toHaveBeenCalledWith(expect.anything(), solo.installationId);
  });

  test("refuses, changing nothing, for a last-member workspace they don't manage", async () => {
    const { me, cookie, solo, org } = await setUp();
    await env.DB.prepare("update workspace_member set role = 'member' where workspace_id = ?")
      .bind(solo.id)
      .run();
    const plan = await (await testing.call(env, "/me/deletion", cookie)).json();
    expect(plan).toMatchObject({ lastMember: [{ id: solo.id, canDelete: false }] });
    const refused = await testing.call(env, "/me", cookie, { confirm: true }, "DELETE");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "ACCOUNT_LAST_MEMBER" } });
    // Nor can they name a workspace that isn't theirs to delete.
    await env.DB.prepare("update workspace_member set role = 'owner' where workspace_id = ?")
      .bind(solo.id)
      .run();
    const shared = await testing.call(
      env,
      "/me",
      cookie,
      { confirm: true, deleteWorkspaces: [org.id] },
      "DELETE",
    );
    expect(shared.status).toBe(409);
    expect(await count('select count(*) as n from "user" where id = ?', me.user.id)).toBe(1);
    expect((await testing.call(env, "/me", cookie)).status).toBe(200);
  });

  test("refuses while a workspace that goes, or only they are in, has a plan that renews", async () => {
    const { me, cookie, personal, org, solo } = await setUp();
    const subscribe = (workspaceId: string, status: string, cancelsAt: number | null = null) =>
      env.DB.prepare(
        `insert into workspace_billing (workspace_id, stripe_customer_id, subscription_status, cancels_at, updated_at)
         values (?1, ?2, ?3, ?4, ?5)
         on conflict (workspace_id) do update set subscription_status = ?3, cancels_at = ?4`,
      )
        .bind(workspaceId, `cus_${workspaceId}`, status, cancelsAt, Date.now())
        .run();
    const plan = async () => (await testing.call(env, "/me/deletion", cookie)).json();
    const remove = () => testing.call(env, "/me", cookie, { confirm: true }, "DELETE");

    // The org's other members can still cancel its plan, so it holds nothing back.
    await subscribe(org.id, "active");
    expect(await plan()).toMatchObject({ renewing: [] });

    // Even kept for its organization, a workspace nobody is in has nobody to cancel its plan.
    await subscribe(personal.id, "active");
    await subscribe(solo.id, "past_due");
    const { renewing } = (await plan()) as { renewing: { id: string }[] };
    expect(renewing.map((workspace) => workspace.id).sort()).toEqual([personal.id, solo.id].sort());
    const refused = await remove();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "ACCOUNT_PLAN_RENEWS" } });
    expect(deleteInstallation).not.toHaveBeenCalled();
    expect(await count('select count(*) as n from "user" where id = ?', me.user.id)).toBe(1);
    expect((await testing.call(env, "/me", cookie)).status).toBe(200);

    // Canceled ahead of its end, or already over: nothing more is charged.
    await subscribe(personal.id, "active", Date.now() + 86_400_000);
    await subscribe(solo.id, "canceled");
    expect(await plan()).toMatchObject({ renewing: [] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    expect((await remove()).status).toBe(200);
  });

  test("still deletes the account when GitHub can't revoke the grant", async () => {
    const { me, cookie } = await setUp();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect((await testing.call(env, "/me", cookie, { confirm: true }, "DELETE")).status).toBe(200);
    expect(await count('select count(*) as n from "user" where id = ?', me.user.id)).toBe(0);
  });
});

describe("DELETE /api/workspaces/:id", () => {
  const exists = (id: string) => count("select count(*) as n from workspace where id = ?", id);
  const credit = (workspace: { id: string }, amount: number) =>
    env.DB.prepare(
      `insert into balance_credit (id, workspace_id, github_account_id, amount_micros, source, idempotency_key, created_at)
       values (?1, ?2, 1, ?3, 'stripe', ?1, ?4)`,
    )
      .bind(crypto.randomUUID(), workspace.id, amount, Date.now())
      .run();

  test("deletes it for an owner who confirms, with the history from before a reinstall", async () => {
    const { cookie, solo } = await setUp();
    const { account_id } = (await env.DB.prepare(
      "select account_id from github_installation where id = ?",
    )
      .bind(solo.installationId)
      .first<{ account_id: number }>())!;
    const old = solo.installationId + 1_000_000;
    await env.DB.prepare(
      `insert into github_installation (id, account_id, account_login, account_type, uninstalled_at, created_at, updated_at)
       values (?1, ?2, 'solo', 'Organization', ?3, ?3, ?3)`,
    )
      .bind(old, account_id, Date.now())
      .run();
    const queued: unknown[] = [];
    const INSTALLATION_TASKS = { send: async (task: unknown) => void queued.push(task) };
    const remove = (body: object) =>
      testing.call(
        { ...env, INSTALLATION_TASKS } as unknown as typeof env,
        `/workspaces/${solo.id}`,
        cookie,
        body,
        "DELETE",
      );
    expect((await remove({})).status).toBe(400);
    expect(await exists(solo.id)).toBe(1);
    expect((await remove({ confirm: true })).status).toBe(200);
    expect(await exists(solo.id)).toBe(0);
    expect(queued).toContainEqual({ kind: "forget-installation", installationId: old });
    expect(deleteInstallation).toHaveBeenCalledWith(expect.anything(), solo.installationId);
  });

  test("refuses an admin, a plan that renews, and credits left", async () => {
    const { cookie, solo } = await setUp();
    const refused = async () => {
      const response = await testing.call(
        env,
        `/workspaces/${solo.id}`,
        cookie,
        { confirm: true },
        "DELETE",
      );
      const { error } = (await response.json()) as { error: { code: string } };
      return [response.status, error.code];
    };
    const role = (name: string) =>
      env.DB.prepare("update workspace_member set role = ? where workspace_id = ?")
        .bind(name, solo.id)
        .run();
    await role("admin");
    expect(await refused()).toEqual([403, "FORBIDDEN"]);
    await role("owner");
    await env.DB.prepare(
      `insert into workspace_billing (workspace_id, stripe_customer_id, subscription_status, updated_at)
       values (?, 'cus_1', 'active', ?)`,
    )
      .bind(solo.id, Date.now())
      .run();
    expect(await refused()).toEqual([409, "WORKSPACE_PLAN_RENEWS"]);
    await env.DB.prepare("update workspace_billing set cancels_at = ?")
      .bind(Date.now() + 86_400_000)
      .run();
    await credit(solo, 5_000_000);
    expect(await refused()).toEqual([409, "WORKSPACE_HAS_CREDITS"]);
    expect(await exists(solo.id)).toBe(1);
    expect(deleteInstallation).not.toHaveBeenCalled();
    // The account can't go around it.
    const account = await testing.call(env, "/me", cookie, { confirm: true }, "DELETE");
    expect(await account.json()).toMatchObject({ error: { code: "ACCOUNT_HAS_CREDITS" } });
  });
});
