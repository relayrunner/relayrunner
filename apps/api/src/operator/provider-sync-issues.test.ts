import { and, eq } from "drizzle-orm";
import { beforeEach, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { sendHealthAlerts } from "./health-issues.ts";
import { checkProviderSyncs, findFailingProviderSyncs } from "./provider-sync-issues.ts";
import * as testing from "../testing.ts";

const c = schema.providerConnection;
const hour = (hours: number) => new Date(Date.UTC(2026, 11, 24) + hours * 3_600_000);
const BAD_REQUEST = '400 from usejog.com: {"error":"bad_request"}';

let env: Env;
let db: Db;
let workspaces: string[];

beforeEach(async () => {
  env = {
    ...(await testing.createTestEnv()),
    OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x",
  } as Env;
  db = createDb(env.DB);
  const { cookie } = await testing.signIn(env);
  workspaces = [];
  for (const slug of ["one", "two", "three", "four"]) {
    const { workspace } = await testing.createWorkspace(env, cookie, slug, `acme-${slug}`);
    workspaces.push(workspace.id);
  }
});

/** Connects a workspace whose last sync failed with `error`, or worked. */
const connect = (workspace: number, provider: string, error?: string, failure = "error") =>
  db.insert(c).values({
    workspaceId: workspaces[workspace]!,
    provider,
    token: "v1.a.b",
    tokenHint: "1234",
    options: {},
    // One that fails may never have synced.
    lastSyncedAt: error ? null : hour(0),
    ...(error && { failure, error, failedAt: hour(0) }),
  });

/** What Slack gets from the health alerts due at `at`. */
async function slack(at: Date) {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("ok"));
  await sendHealthAlerts(env, at, fetcher as unknown as typeof fetch);
  return fetcher.mock.calls.map(
    ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
  );
}

test("tells operators once a provider's syncs fail for most accounts three hours in a row, and when they work", async () => {
  await connect(0, "jog", BAD_REQUEST);
  // Details after the first colon can differ.
  await connect(1, "jog", '400 from usejog.com: {"error":"other"}');
  await connect(2, "jog");
  for (const hours of [0, 1]) {
    await checkProviderSyncs(db, hour(hours));
    expect(await slack(hour(hours))).toEqual([]);
  }
  await checkProviderSyncs(db, hour(2));
  expect(await slack(hour(2))).toEqual([
    "Syncing usage from Jog failed 3 times in a row over 2 hours: 400 from usejog.com (2 of 3 accounts)",
  ]);
  await checkProviderSyncs(db, hour(3));
  expect(await slack(hour(3))).toEqual([]);

  await db.update(c).set({ failure: null, error: null }).where(eq(c.provider, "jog"));
  await checkProviderSyncs(db, hour(4));
  expect(await slack(hour(4))).toEqual([
    "Syncing usage from Jog works again, after 4 hours of failures.",
  ]);
});

test("a recovery in between starts the count again", async () => {
  await connect(0, "jog", BAD_REQUEST);
  await connect(1, "jog", BAD_REQUEST);
  const one = and(eq(c.provider, "jog"), eq(c.workspaceId, workspaces[0]!));
  await checkProviderSyncs(db, hour(0));
  await checkProviderSyncs(db, hour(1));
  await db.update(c).set({ failure: null, error: null }).where(one);
  await checkProviderSyncs(db, hour(2));
  await db.update(c).set({ failure: "error", error: BAD_REQUEST }).where(one);
  await checkProviderSyncs(db, hour(3));
  await checkProviderSyncs(db, hour(4));
  expect(await slack(hour(4))).toEqual([]);
});

test("one account's failure, half of them, different errors and refused tokens stay quiet", async () => {
  await connect(0, "jog", BAD_REQUEST);
  await connect(0, "depot", "502 from api.depot.dev");
  await connect(1, "depot", "502 from api.depot.dev");
  await connect(2, "depot");
  await connect(3, "depot");
  await connect(0, "avrea", "503 from api.avrea.com: busy");
  await connect(1, "avrea", "No GitHub account");
  await connect(0, "warpbuild", "401 from api.warpbuild.com", "token_rejected");
  await connect(1, "warpbuild", "401 from api.warpbuild.com", "token_rejected");
  expect(await findFailingProviderSyncs(db)).toEqual([]);
});
