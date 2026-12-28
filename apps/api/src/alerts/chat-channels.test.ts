import type { ChatAlert } from "@relayrunner/email/catalog";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { WorkspaceAlert } from "../operator/health-issues.ts";
import { findIntegrationProblems } from "../operator/integration-issues.ts";
import * as testing from "../testing.ts";
import type { ChatChannelView } from "./chat-channels.ts";
import { postToChat } from "./chat-send.ts";
import { sendWorkspaceAlerts } from "./workspace-alerts.ts";

const KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const TOKEN = `123456789:${"a".repeat(35)}`;
const SLACK = "https://hooks.slack.com/services/T0/B0/secretabcd";
const telegram = { kind: "telegram", token: TOKEN, chat: "-1001234567890" };

let env: Env;
let db: Db;
let cookie: string;
let workspace: { id: string; installationId: number };
let posts: { url: string; body: Record<string, any> }[];
/** What the chats answer. */
let answer: () => Response;
const email = vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
  messageId: "m",
}));

beforeEach(async () => {
  env = await testing.createTestEnv({ env: { PROVIDER_TOKEN_KEY: { get: async () => KEY } } });
  env = { ...env, EMAIL: { send: email } as unknown as SendEmail };
  db = createDb(env.DB);
  ({ cookie } = await testing.signIn(env));
  workspace = (await testing.createWorkspace(env, cookie, "Acme", "acme")).workspace;
  email.mockClear();
  posts = [];
  answer = () => new Response("{}");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    return answer();
  });
});
afterEach(() => vi.unstubAllGlobals());

const add = (target: unknown, alerts: ChatAlert[], as = cookie) =>
  testing.call(env, "/chat-channels", as, { target, alerts });
async function added(target: unknown, alerts: ChatAlert[]) {
  const channel = (await (await add(target, alerts)).json()) as ChatChannelView;
  posts.length = 0;
  return channel;
}
const list = async (as = cookie) =>
  (
    (await (await testing.call(env, "/chat-channels", as)).json()) as {
      channels: ChatChannelView[];
    }
  ).channels;

describe("adding a chat", () => {
  test("posts to it first, and never gives the secret back", async () => {
    const response = await add(telegram, ["runner-offline", "long-wait"]);
    expect(response.status).toBe(200);
    expect(posts).toMatchObject([
      {
        url: `https://api.telegram.org/bot${TOKEN}/sendMessage`,
        body: { chat_id: "-1001234567890", text: "Acme's RelayRunner alerts will show up here." },
      },
    ]);
    const [channel] = await list();
    expect(channel).toMatchObject({
      kind: "telegram",
      hint: "-1001234567890",
      alerts: ["long-wait", "runner-offline"],
      error: null,
    });
    expect(JSON.stringify([await response.json(), channel])).not.toContain(TOKEN);
    const [row] = await db.select().from(schema.chatChannel);
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    const activity = await testing.call(env, "/activity?filter=settings", cookie);
    expect(await activity.json()).toMatchObject({
      items: [{ type: "settings.chat_channel", data: { chat: "telegram", change: "added" } }],
    });
  });

  test("one that doesn't take the message isn't saved", async () => {
    answer = () =>
      Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 });
    const response = await add(telegram, ["long-wait"]);
    expect(await response.json()).toMatchObject({
      error: {
        code: "CHAT_CHANNEL_REFUSED",
        message: "Telegram said: Bad Request: chat not found",
      },
    });
    expect(await list()).toEqual([]);
  });

  test.each([
    { kind: "slack", url: "https://example.com/services/T0/B0/abc" },
    { kind: "slack", url: "https://hooks.slack.com.example.com/services/T0/B0/abc" },
    { kind: "slack", url: "http://hooks.slack.com/services/T0/B0/abc" },
    { kind: "slack", url: "https://hooks.slack.com:8443/services/T0/B0/abc" },
    { kind: "discord", url: "https://discord.com/api/users/@me" },
    { kind: "telegram", token: "123/../x", chat: "1" },
    { kind: "telegram", token: TOKEN, chat: "not a chat" },
  ])("refuses $kind $url$chat without calling it", async (target) => {
    const response = await add(target, ["long-wait"]);
    expect(await response.json()).toMatchObject({ error: { code: "CHAT_CHANNEL_INVALID" } });
    expect(posts).toEqual([]);
  });

  test("stops at five, also for chats added at the same moment", async () => {
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => add(telegram, ["long-wait"])),
    );
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(5);
    expect(statuses.filter((status) => status === 409)).toHaveLength(7);
    expect(await list()).toHaveLength(5);
    // Full before anything is posted.
    posts.length = 0;
    expect((await add(telegram, ["long-wait"])).status).toBe(409);
    expect(posts).toEqual([]);
  });

  test("keeps the Discord thread a webhook names", async () => {
    const url = "https://discord.com/api/webhooks/1/abcdwxyz";
    const response = await add({ kind: "discord", url: `${url}?wait=true&thread_id=42` }, [
      "long-wait",
    ]);
    expect(await response.json()).toMatchObject({ hint: "wxyz" });
    expect(posts[0]!.url).toBe(`${url}?thread_id=42`);
    const refused = await add({ kind: "discord", url: `${url}?thread_id=x` }, ["long-wait"]);
    expect(refused.status).toBe(400);
    expect(posts).toHaveLength(1);
  });
});

test("members can look, and only the workspace's owners and admins can change its chats", async () => {
  const { id } = await added(telegram, ["long-wait"]);
  const member = await testing.joinWorkspace(env, workspace.id, "member");
  expect(await list(member.cookie)).toHaveLength(1);
  expect((await add(telegram, ["long-wait"], member.cookie)).status).toBe(403);

  const other = await testing.signIn(env);
  await testing.createWorkspace(env, other.cookie, "Other", "other");
  expect(await list(other.cookie)).toEqual([]);
  for (const [path, body, method] of [
    [`/chat-channels/${id}`, { alerts: ["runner-offline"] }, "PUT"],
    [`/chat-channels/${id}/test`, {}, "POST"],
    [`/chat-channels/${id}`, undefined, "DELETE"],
  ] as const)
    expect((await testing.call(env, path, other.cookie, body, method)).status).toBe(404);
  expect(posts).toEqual([]);
  expect((await list())[0]!.alerts).toEqual(["long-wait"]);

  expect(
    (await testing.call(env, `/chat-channels/${id}`, cookie, undefined, "DELETE")).status,
  ).toBe(200);
  expect(await list()).toEqual([]);
});

describe("alerts", () => {
  const alert = (
    problem: WorkspaceAlert["problem"],
    reminder: WorkspaceAlert["reminder"] = false,
  ): WorkspaceAlert => ({ workspaceId: workspace.id, problem, reminder, since: new Date() });
  const offline = () =>
    alert({
      kind: "runner-offline",
      machine: "build-mac",
      machineId: "m1",
      since: new Date(),
    });
  const removed = () =>
    alert({ kind: "runner-removed", machine: "build-01", machineId: "m2" }, true);

  test("go to each chat in one message, with only the kinds it asked for", async () => {
    await added(telegram, ["runner-offline", "runner-problem"]);
    await added({ kind: "slack", url: SLACK }, ["runner-problem"]);
    await added({ kind: "slack", url: SLACK }, ["long-wait"]);
    await sendWorkspaceAlerts(env, db, [offline(), removed()]);
    expect(posts).toHaveLength(2);
    const text = posts.find((post) => post.body.chat_id)!.body.text as string;
    expect(text).toContain("[Acme] build-mac is offline\n");
    expect(text).toContain("[Acme] Reminder: build-01 was removed on GitHub\n");
    expect(text).toContain("workspace=acme");
    const slack = posts.find((post) => post.url === SLACK)!.body.text as string;
    expect(slack).not.toContain("build-mac");
    expect(email).toHaveBeenCalledTimes(2);
  });

  test("still go out by email when a chat fails, and the chat says why", async () => {
    await added(telegram, ["runner-offline"]);
    answer = () => {
      throw new Error(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage`);
    };
    await sendWorkspaceAlerts(env, db, [offline()]);
    expect(email).toHaveBeenCalledTimes(1);
    expect((await list())[0]!.error).toBe("Couldn't reach Telegram.");
    answer = () => new Response("{}");
    await sendWorkspaceAlerts(env, db, [offline()]);
    expect((await list())[0]!.error).toBeNull();
  });

  test("pause a chat nothing has reached for days, tell its workspace, and start again with a test", async () => {
    const { id } = await added(telegram, ["runner-offline"]);
    const [day0, day2, day3, day4] = [0, 2, 3, 4].map((days) => days * 86_400_000 + Date.now());
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const failAt = async (at: number) => {
        vi.setSystemTime(at);
        await sendWorkspaceAlerts(env, db, [offline()]);
        return (await list())[0]!.pausedAt;
      };
      answer = () => new Response("{}", { status: 401 });
      expect(await failAt(day0!)).toBeNull();
      expect(await failAt(day2!)).toBeNull();
      expect(await findIntegrationProblems(db)).toEqual([]);
      expect(await failAt(day3!)).toBe(new Date(day3!).toISOString());
      // Nothing more goes there, and the workspace has a problem to hear about.
      const before = posts.length;
      expect(await failAt(day4!)).toBe(new Date(day3!).toISOString());
      expect(posts).toHaveLength(before);
      expect(await findIntegrationProblems(db, [workspace.id])).toMatchObject([
        {
          key: `integration:chat-paused:${workspace.id}:${id}`,
          kind: "chat-paused",
          chat: "Telegram",
        },
      ]);

      const test = () => testing.call(env, `/chat-channels/${id}/test`, cookie, {});
      expect(await (await test()).json()).toMatchObject({
        sent: { ok: false },
        channel: { pausedAt: new Date(day3!).toISOString() },
      });
      answer = () => new Response("{}");
      expect(await (await test()).json()).toMatchObject({
        sent: { ok: true },
        channel: { pausedAt: null, error: null },
      });
      expect(await findIntegrationProblems(db)).toEqual([]);
      await sendWorkspaceAlerts(env, db, [offline()]);
      expect(posts.at(-1)!.body.text).toContain("build-mac is offline");
      // One failure after that starts counting from now.
      answer = () => new Response("{}", { status: 401 });
      expect(await failAt(day4! + 1)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("still go out by email before the table's migration", async () => {
    await env.DB.prepare("drop table chat_channel").run();
    await sendWorkspaceAlerts(env, db, [offline()]);
    expect(email).toHaveBeenCalledTimes(1);
    expect(await list()).toEqual([]);
  });
});

test("names in an alert can't ping a channel or run past the chat's limit", async () => {
  const text = `<!channel> & @everyone ${"x".repeat(5_000)}`;
  await postToChat({ kind: "slack", url: SLACK }, text);
  await postToChat({ kind: "discord", url: "https://discord.com/api/webhooks/1/abc" }, text);
  expect(posts[0]!.body.text).toMatch(/^&lt;!channel&gt; &amp; @everyone/);
  expect(posts[1]!.body.allowed_mentions).toEqual({ parse: [] });
  expect(posts[1]!.body.content.length).toBeLessThanOrEqual(2_000);
});
