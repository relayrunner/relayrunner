import { readdirSync, readFileSync } from "node:fs";
import { makeSignature } from "better-auth/crypto";
import { expect } from "vitest";
import { parseJsonc } from "../scripts/container-images.ts";
import { app } from "./app.ts";
import { createAuth } from "./auth/auth.ts";
import type { LeasePrice } from "@relayrunner/providers";
import { type Db, createDb, schema } from "./db/index.ts";
import type { Env } from "./env.ts";
import { forgetKnownInstallationIds } from "./github/installation-ids.ts";
import { forgetRecentInstallations } from "./github/installations.ts";
import { createTestD1 } from "./testing-d1.ts";
import { createTestPostgres, testPostgresUrl } from "./testing-postgres.ts";
import { createTestR2 } from "./testing-r2.ts";

// Test helpers for running the app against the vars in wrangler.jsonc, an in-memory D1
// (testing-d1.ts) with the committed migrations, and an in-memory R2 for dead letters. Durable
// Objects, queues and email are left out: a test that needs one stubs it. `before` stops short of
// the migration with that file name, for testing a migration on data; `env` replaces bindings.
export async function createTestEnv({
  before,
  env: overrides,
}: { before?: string; env?: Partial<Env> } = {}) {
  const env: Env = {
    ...vars,
    // Production's says Postgres. Here `DB` below is the database, whichever one it is.
    APP_DATABASE: undefined,
    DB: before ? await migratedD1(before) : await createTestDb(),
    DEAD_LETTERS: createTestR2(),
    BETTER_AUTH_URL: "http://localhost:8787",
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
    GITHUB_APP_CLIENT_ID: "id",
    GITHUB_APP_CLIENT_SECRET: "secret",
    GITHUB_APP_SLUG: "relayrunner-test",
    // Messages sent to it go nowhere; a test that reads them passes its own.
    INSTALLATION_TASKS: {
      send: async () => {},
      sendBatch: async () => {},
    } as unknown as Env["INSTALLATION_TASKS"],
    ...overrides,
  };
  // Test files share modules, so another file's installation could have the same id.
  forgetRecentInstallations();
  forgetKnownInstallationIds();
  return env;
}

/** Whether these tests run on Postgres (docs/postgres.md), for ones about SQLite's own query plans. */
export const onPostgres = Boolean(testPostgresUrl);

const migrations = new URL("../migrations/", import.meta.url);
const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const { vars } = parseJsonc(wrangler) as { vars: Env };

// Running every migration takes far longer than most tests, so each worker does it once and every
// test starts from a copy.
let migrated: Promise<ArrayBuffer> | undefined;
const dumpMigrated = async () => (await migratedD1()).dump();

const createTestDb = async () =>
  testPostgresUrl
    ? createTestPostgres(expect.getState().testPath)
    : createTestD1(await (migrated ??= dumpMigrated()));

async function migratedD1(before?: string) {
  const DB = createTestD1();
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql") && (!before || name < before))
    .sort())
    await applyMigration({ DB }, file);
  return DB;
}

export async function applyMigration(env: Pick<Env, "DB">, file: string) {
  for (const statement of readFileSync(new URL(file, migrations), "utf8").split(
    "--> statement-breakpoint",
  )) {
    if (statement.trim()) await env.DB.prepare(statement).run();
  }
}

let users = 0;

// A user with a session cookie and, like a real GitHub sign-in, a GitHub account holding a token.
export async function signIn(env: Env) {
  const ctx = await createAuth(env).$context;
  users += 1;
  const user = await ctx.internalAdapter.createUser(
    { name: `User ${users}`, email: `user${users}@example.com`, emailVerified: true },
    { method: "admin" },
  );
  const githubToken = `gho_user${users}`;
  const githubId = 1000 + users;
  await ctx.internalAdapter.createAccount({
    userId: user.id,
    providerId: "github",
    accountId: String(githubId),
    accessToken: githubToken,
  });
  // As if their memberships were just read from GitHub, so listing workspaces doesn't ask GitHub
  // (memberships.test.ts covers the sync).
  await env.DB.prepare('update "user" set installations_synced_at = ? where id = ?')
    .bind(Date.now(), user.id)
    .run();
  const session = await ctx.internalAdapter.createSession(user.id);
  const signed = `${session.token}.${await makeSignature(session.token, env.BETTER_AUTH_SECRET)}`;
  return {
    user,
    githubId,
    githubToken,
    cookie: `better-auth.session_token=${encodeURIComponent(signed)}`,
  };
}

// signIn, as an operator (user.role 'operator').
export async function signInOperator(env: Env) {
  const signedIn = await signIn(env);
  await env.DB.prepare(`update "user" set role = 'operator' where id = ?`)
    .bind(signedIn.user.id)
    .run();
  return signedIn;
}

export function call(env: Env, path: string, cookie: string, body?: unknown, method = "POST") {
  // No body and no method is a GET; a DELETE needs no body.
  const init: RequestInit =
    body === undefined && method !== "DELETE"
      ? { headers: { cookie } }
      : {
          method,
          headers: { cookie, "content-type": "application/json", origin: env.BETTER_AUTH_URL },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        };
  return app.request(`/api${path}`, init, env);
}

let installations = 0;

// A workspace owned by the signed-in user, made active. Users can't create workspaces (#316):
// each is a GitHub App installation, so this records a stand-in installation (id
// `workspace.installationId`) and its workspace, the way the Setup URL would. A test that needs a
// particular installation swaps it in with useInstallation.
export async function createWorkspace(env: Env, cookie: string, name: string, slug: string) {
  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  expect(session).not.toBeNull();
  const userId = session!.user.id;
  installations += 1;
  const installationId = 900_000_000 + installations;
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (?, ?, ?, 'Organization', ?, ?)",
    ).bind(installationId, installationId, slug, now, now),
    env.DB.prepare(
      "insert into workspace (id, installation_id, name, slug, created_at) values (?, ?, ?, ?, ?)",
    ).bind(id, installationId, name, slug, now),
    env.DB.prepare(
      "insert into workspace_member (id, workspace_id, user_id, role, created_at) values (?, ?, ?, 'owner', ?)",
    ).bind(crypto.randomUUID(), id, userId, now),
  ]);
  const active = await call(env, "/auth/organization/set-active", cookie, { organizationId: id });
  expect(active.status).toBe(200);
  return {
    workspace: { id, name, slug, installationId, members: [{ userId, role: "owner" }] },
    cookie: withSetCookies(cookie, active),
  };
}

// Makes an installation the test already recorded the workspace's own, dropping the stand-in
// createWorkspace made.
export async function useInstallation(env: Env, workspaceId: string, installationId: number) {
  const row = await env.DB.prepare("select installation_id from workspace where id = ?")
    .bind(workspaceId)
    .first<{ installation_id: number }>();
  await env.DB.prepare("update workspace set installation_id = ? where id = ?")
    .bind(installationId, workspaceId)
    .run();
  if (row && row.installation_id !== installationId)
    await env.DB.prepare("delete from github_installation where id = ?")
      .bind(row.installation_id)
      .run();
}

// Keeps the cookies a response sets, like a browser would.
export function withSetCookies(cookie: string, response: Response) {
  const jar = new Map(cookie.split("; ").map((pair) => pair.split("=", 2) as [string, string]));
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const index = pair.indexOf("=");
    jar.set(pair.slice(0, index), pair.slice(index + 1));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

// A new user added to an existing workspace with the given role, with that workspace active.
// A shortcut past syncing their membership from GitHub (memberships.test.ts covers that).
export async function joinWorkspace(env: Env, workspaceId: string, role: "admin" | "member") {
  const { user, githubId, githubToken, cookie } = await signIn(env);
  await createAuth(env).api.addMember({
    body: { organizationId: workspaceId, userId: user.id, role },
  });
  const active = await call(env, "/auth/organization/set-active", cookie, {
    organizationId: workspaceId,
  });
  expect(active.status).toBe(200);
  return { user, githubId, githubToken, cookie: withSetCookies(cookie, active) };
}

/** The columns an archive stream's schema declares (archive/<name>.schema.json), in order. */
export function archiveFields(name: "ci_jobs" | "ci_runs"): string[] {
  const file = new URL(`../archive/${name}.schema.json`, import.meta.url);
  const { fields } = JSON.parse(readFileSync(file, "utf8")) as { fields: { name: string }[] };
  return fields.map((field) => field.name);
}

/** A test listed price's id, from its key and price. */
export const testListedPriceId = (price: Pick<LeasePrice, "key" | "priceUsd">) =>
  `lpr_test_${price.key}_${price.priceUsd}`;

/** The mock provider's 2 vCPU listed price (relayrunner/mock-provider src/rates.ts), as a lease is priced at it. */
export const MOCK_PRICE = {
  listedPriceId: "lpr_test_mock-2vcpu-linux_0.0036",
  key: "mock-2vcpu-linux",
  priceUsd: "0.0036",
  unit: "machine_minute",
  minimumSeconds: 60,
  incrementSeconds: 1,
} as const satisfies LeasePrice;

/**
 * Links a lease to a listed price (MOCK_PRICE by default), as the pick does when it asks. The
 * listed price's id comes from its key and price (testListedPriceId).
 */
export async function linkLeasePrice(
  db: Db,
  requestId: string,
  price: Omit<LeasePrice, "listedPriceId"> = MOCK_PRICE,
) {
  const id = testListedPriceId(price);
  await db
    .insert(schema.providerListedPrice)
    .values({
      id,
      provider: "mock",
      priceKey: price.key,
      item: "machine",
      basis: "fixed",
      unit: price.unit,
      priceUsd: price.priceUsd,
      minimumSeconds: price.minimumSeconds,
      incrementSeconds: price.incrementSeconds,
      from: null,
      entry: { key: price.key, price_usd: price.priceUsd },
      firstReadAt: new Date(0),
    })
    .onConflictDoNothing();
  await db.insert(schema.leasePrice).values({ requestId, item: "machine", listedPriceId: id });
  return id;
}

/**
 * `db`, and the most of its reads of jobs or runs that ran at once, as D1 would have queued them.
 * Small lookups, such as the price book's, don't count.
 */
export function watchOverlap(db: Db) {
  let running = 0;
  let most = 0;
  const count = async <T>(run: () => Promise<T>) => {
    running += 1;
    most = Math.max(most, running);
    try {
      return await run();
    } finally {
      running -= 1;
    }
  };
  // Statements stay D1's own objects, so `batch` still accepts them.
  const watch = (statement: D1PreparedStatement) => {
    const bind = statement.bind.bind(statement);
    statement.bind = (...values) => watch(bind(...values));
    for (const method of ["all", "raw", "first", "run"] as const) {
      const call = (statement[method] as (...args: unknown[]) => Promise<unknown>).bind(statement);
      (statement[method] as unknown) = (...args: unknown[]) => count(() => call(...args));
    }
    return statement;
  };
  const d1 = db.$client;
  const watched = createDb({
    prepare: (query: string) => {
      const statement = d1.prepare(query);
      return /\b(job_timing|workflow_run)\b/.test(query) ? watch(statement) : statement;
    },
    batch: (statements: D1PreparedStatement[]) => d1.batch(statements),
  } as D1Database);
  return { db: watched, most: () => most };
}

/**
 * A report's answer with its lists in one order, to compare two ways of reading it: ties come in the
 * order they were read, and sums of dollars differ in their last digits by the order of adding.
 */
export function ordered(value: unknown): unknown {
  if (typeof value === "number") return Number(value.toPrecision(12));
  if (Array.isArray(value))
    return value
      .map(ordered)
      .map((item) => [JSON.stringify(item), item] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, item]) => item);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, item]) => [key, ordered(item)]),
    );
  return value;
}
