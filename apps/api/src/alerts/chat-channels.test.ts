import { eq, sql } from "drizzle-orm";
import type { ChatAlert } from "@relayrunner/email/catalog";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { WorkspaceAlert } from "../operator/health-issues.ts";
import { findIntegrationProblems } from "../operator/integration-issues.ts";
import * as testing from "../testing.ts";
import type { ChatChannelView } from "./chat-channels.ts";
import { postToChat } from "./chat-send.ts";
import { postFailedJobs } from "./failed-jobs.ts";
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

  test("shows a Telegram chat by the name its messages come back with", async () => {
    const says = (chat: unknown) => () => Response.json({ ok: true, result: { chat } });
    answer = says({ id: -1001234567890, type: "supergroup", title: "Acme deploys" });
    const { id, hint } = await added(telegram, ["long-wait"]);
    expect(hint).toBe("Acme deploys");
    answer = says({ id: -1001234567890, type: "supergroup", title: "Acme CI" });
    await testing.call(env, `/chat-channels/${id}/test`, cookie, {});
    expect(await list()).toMatchObject([{ hint: "Acme CI" }]);
    // An answer without a chat keeps the name it had.
    answer = () => new Response("{}");
    await testing.call(env, `/chat-channels/${id}/test`, cookie, {});
    expect(await list()).toMatchObject([{ hint: "Acme CI" }]);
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

describe("finding a bot's Telegram chats", () => {
  const find = (token = TOKEN, as = cookie) =>
    testing.call(env, "/chat-channels/telegram-chats", as, { token });
  const urls: string[] = [];
  const telegramSays = (updates: unknown, status = 200) => {
    urls.length = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return url.endsWith("/getMe")
        ? Response.json({ ok: true, result: { id: 1, username: "acme_ci_bot" } })
        : Response.json(updates, { status });
    });
  };
  const ada = { id: 42, type: "private", first_name: "Ada", last_name: "L" };
  const group = { id: -5, type: "group", title: "CI" };
  const ops = { id: -1001, type: "supergroup", title: "Ops" };
  const news = { id: -1002, type: "channel", title: "News" };
  const member = (chat: unknown, status: string) => ({
    my_chat_member: { chat, new_chat_member: { status } },
  });

  test("lists each once, the latest first, without the ones it left", async () => {
    telegramSays({
      ok: true,
      result: [
        { update_id: 1, message: { chat: ada, text: "/start" } },
        { update_id: 2, ...member(ops, "member") },
        { update_id: 3, ...member(news, "administrator") },
        { update_id: 4, message: { chat: group, migrate_to_chat_id: -1001 } },
        { update_id: 5, channel_post: { chat: news } },
        { update_id: 6, message: { chat: ada } },
        { update_id: 7, ...member({ ...ops, id: -1003 }, "member") },
        { update_id: 8, ...member({ ...ops, id: -1003 }, "kicked") },
        { update_id: 9, something_new: { chat: "?" } },
        { update_id: 10, message: { chat: { id: "?" } } },
      ],
    });
    const response = await find();
    expect(await response.json()).toEqual({
      bot: "acme_ci_bot",
      chats: [
        { id: "42", name: "Ada L", type: "private" },
        { id: "-1002", name: "News", type: "channel" },
        { id: "-1001", name: "Ops", type: "supergroup" },
      ],
    });
    // No offset or allowed_updates: either would change what the bot's other reader gets.
    expect(urls.sort()).toEqual([
      `https://api.telegram.org/bot${TOKEN}/getMe`,
      `https://api.telegram.org/bot${TOKEN}/getUpdates`,
    ]);
    expect(await list()).toEqual([]);
  });

  test("names the bot, but no chats, when another program reads its messages", async () => {
    telegramSays({ ok: false, description: "Conflict" }, 409);
    expect(await (await find()).json()).toEqual({ bot: "acme_ci_bot", chats: null });
  });

  test("says why it can't, without the token", async () => {
    telegramSays({ ok: false, description: "no" }, 401);
    const text = await (await find()).text();
    expect(text).toContain("Telegram doesn't know that bot token.");
    expect(text).not.toContain(TOKEN);
  });

  test("calls nothing for what isn't a token, or for a member", async () => {
    telegramSays({ ok: true, result: [] });
    expect((await find("1/../x")).status).toBe(400);
    const { cookie: theirs } = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await find(TOKEN, theirs)).status).toBe(403);
    expect(urls).toEqual([]);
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
    [`/chat-channels/${id}/pause`, {}, "POST"],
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

  test("skip a chat someone paused, which isn't a problem, until it's resumed", async () => {
    const { id } = await added(telegram, ["runner-offline"]);
    const post = async (what: string) =>
      (await testing.call(env, `/chat-channels/${id}/${what}`, cookie, {})).json();
    // An alert on its way as someone pauses doesn't start the chat again, or fail it.
    for (const status of [200, 500]) {
      vi.stubGlobal("fetch", async () => {
        await post("pause");
        return new Response("{}", { status });
      });
      await sendWorkspaceAlerts(env, db, [offline()]);
      expect((await list())[0]).toMatchObject({ pausedAt: expect.any(String), error: null });
      vi.stubGlobal("fetch", async () => new Response("{}"));
      expect(await post("test")).toMatchObject({ channel: { pausedAt: null } });
    }
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return answer();
    });
    await post("pause");
    await post("pause");
    await sendWorkspaceAlerts(env, db, [offline()]);
    expect(posts).toEqual([]);
    expect(email).toHaveBeenCalled();

    // Resuming a chat that's gone says why, and it stays paused.
    answer = () => new Response("{}", { status: 401 });
    expect(await post("test")).toMatchObject({
      sent: { ok: false },
      channel: { pausedAt: expect.any(String), error: "Telegram doesn't know that bot token." },
    });
    expect(await findIntegrationProblems(db)).toEqual([]);
    answer = () => new Response("{}");
    await post("test");
    await sendWorkspaceAlerts(env, db, [offline()]);
    expect(posts.at(-1)!.body.text).toContain("build-mac is offline");

    const activity = await testing.call(env, "/activity?filter=settings", cookie);
    const { items } = (await activity.json()) as { items: { data: { change: string } }[] };
    expect(items.map(({ data }) => data.change).reverse()).toEqual([
      "added",
      "paused",
      "resumed",
      "paused",
      "resumed",
      "paused",
      "resumed",
    ]);
  });

  test("still go out by email before the table's migration", async () => {
    await env.DB.prepare("drop table chat_failed_job").run();
    await env.DB.prepare("drop table chat_channel").run();
    await sendWorkspaceAlerts(env, db, [offline()]);
    expect(email).toHaveBeenCalledTimes(1);
    expect(await list()).toEqual([]);
  });
});

describe("failed jobs", () => {
  const MIN = 60_000;
  let start: number;
  let ids = 5_000_000;
  beforeEach(() => {
    // The next full hour, since a sweep looks for more at some minutes than at others.
    start = Math.ceil(Date.now() / (60 * MIN)) * 60 * MIN;
  });
  type Options = { conclusion?: string; branch?: string; event?: string; status?: string };
  const base = () => ({
    installationId: workspace.installationId,
    repositoryId: 1,
    repositoryFullName: "acme/api",
    workflowName: "CI",
    runAttempt: 1,
  });
  const storeRun = (id: number, options: Options = {}) =>
    db.insert(schema.workflowRun).values({
      ...base(),
      id,
      event: options.event ?? "push",
      status: options.status ?? "completed",
      headSha: "abc",
      githubUpdatedAt: new Date(start),
      headBranch: options.branch ?? "main",
      defaultBranch: "main",
    });
  const storeJob = (id: number, minute: number, options: Options = {}, runId = id) =>
    db.insert(schema.jobTiming).values({
      ...base(),
      id,
      runId,
      name: `job-${id}`,
      labels: ["ubuntu-latest"],
      runnerName: "r",
      conclusion: options.conclusion ?? "failure",
      startedAt: new Date(start),
      completedAt: new Date(start + minute * MIN),
    });
  async function job(minute: number, options: Options = {}) {
    const id = (ids += 1);
    await storeRun(id, options);
    await storeJob(id, minute, options);
    return id;
  }
  const sweep = (minute: number) => postFailedJobs(env, db, new Date(start + minute * MIN));
  const claims = () => db.select().from(schema.chatFailedJob);

  test("are posted once, from the default branch only", async () => {
    await added(telegram, ["failed-jobs"]);
    const failed = await job(5);
    const timedOut = await job(6, { conclusion: "timed_out" });
    await job(5, { conclusion: "success" });
    await job(5, { conclusion: "cancelled" });
    await job(5, { branch: "feat/cart" });
    await sweep(15);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.text).toBe(
      [
        "[Acme] 2 jobs failed on the default branch",
        `acme/api (main): CI / job-${failed}\nhttps://github.com/acme/api/actions/runs/${failed}/job/${failed}`,
        `acme/api (main): CI / job-${timedOut}\nhttps://github.com/acme/api/actions/runs/${timedOut}/job/${timedOut}`,
      ].join("\n\n"),
    );
    await sweep(30);
    expect(posts).toHaveLength(1);
  });

  test.each([
    "pull_request",
    "pull_request_target",
    "pull_request_review",
    "pull_request_review_comment",
  ])("leave out a fork's main, on %s", async (event) => {
    await added(telegram, ["failed-jobs"]);
    await job(5, { event });
    await sweep(15);
    expect(posts).toEqual([]);
  });

  test("still go out when the job or its run is stored late", async () => {
    await added(telegram, ["failed-jobs"]);
    await job(5);
    await sweep(15);
    // Finished before the job already posted, and stored hours after it.
    const late = await job(4);
    const runless = (ids += 1);
    await storeJob(runless, 5);
    await sweep(195);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body.text).toContain("1 job failed");
    expect(posts[1]!.body.text).toContain(`job-${late}\n`);
    await storeRun(runless);
    await sweep(210);
    expect(posts).toHaveLength(3);
    expect(posts[2]!.body.text).toContain(`job-${runless}\n`);
  });

  test("wait for the rest of their run, to go out as one message", async () => {
    await added(telegram, ["failed-jobs"]);
    const first = await job(1, { status: "in_progress" });
    await sweep(2);
    // Another job of the same run.
    await storeJob((ids += 1), 3, {}, first);
    await sweep(15);
    expect(posts).toEqual([]);
    const ended = (at: number) =>
      db
        .update(schema.workflowRun)
        .set({ status: "completed", updatedAt: new Date(start + at * MIN) })
        .where(eq(schema.workflowRun.id, first));
    // Its last job can still be on its way.
    await ended(16);
    await sweep(16);
    expect(posts).toEqual([]);
    await sweep(17);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.text).toContain("2 jobs failed");

    // A run that never says it ended doesn't hold its failure back for good.
    await job(18, { status: "in_progress" });
    await sweep(47);
    expect(posts).toHaveLength(1);
    await sweep(48);
    expect(posts).toHaveLength(2);
  });

  test("are looked for further back every 15 minutes", async () => {
    await added(telegram, ["failed-jobs"]);
    await job(1);
    await sweep(80);
    expect(posts).toEqual([]);
    await sweep(90);
    expect(posts).toHaveLength(1);
  });

  test("aren't posted again when noting the post fails, or by two sweeps at once", async () => {
    const { id } = await added(telegram, ["failed-jobs"]);
    await job(5);
    // The database goes away as the chat takes the message.
    const { update } = db;
    answer = () => {
      db.update = () => {
        throw new Error("the database is away");
      };
      return new Response("{}");
    };
    await sweep(15);
    db.update = update;
    answer = () => new Response("{}");
    await sweep(30);
    expect(posts).toHaveLength(1);

    await job(31);
    await Promise.all([sweep(45), sweep(45), sweep(45)]);
    expect(posts).toHaveLength(2);
    expect((await claims()).map(({ channelId }) => channelId)).toEqual([id, id]);
  });

  test("are tried again after a message that didn't arrive, with the ones since", async () => {
    await added(telegram, ["failed-jobs"]);
    await job(5);
    answer = () => new Response("{}", { status: 500 });
    await sweep(15);
    expect(await claims()).toEqual([]);
    answer = () => new Response("{}");
    await job(20);
    await sweep(30);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body.text).toContain("2 jobs failed");
    await sweep(45);
    expect(posts).toHaveLength(2);
  });

  test("go to each chat that asks, but not to a paused one", async () => {
    await added(telegram, ["failed-jobs"]);
    await added({ kind: "slack", url: SLACK }, ["failed-jobs"]);
    const paused = await added(telegram, ["failed-jobs"]);
    await db
      .update(schema.chatChannel)
      .set({ pausedAt: new Date() })
      .where(eq(schema.chatChannel.id, paused.id));
    await job(5);
    await sweep(15);
    expect(posts.map(({ url }) => new URL(url).host).sort()).toEqual([
      "api.telegram.org",
      "hooks.slack.com",
    ]);
  });

  test("list five and count the rest", async () => {
    await added(telegram, ["failed-jobs"]);
    for (let n = 0; n < 7; n++) await job(5);
    await sweep(15);
    expect(posts[0]!.body.text).toContain("7 jobs failed");
    expect(posts[0]!.body.text).toMatch(/and 2 more$/);
  });

  test("start when a chat is added or asks for them", async () => {
    await job(-120);
    const { id } = await added(telegram, ["long-wait"]);
    await job(1);
    await sweep(15);
    expect(posts).toEqual([]);
    await testing.call(env, `/chat-channels/${id}`, cookie, { alerts: ["failed-jobs"] }, "PUT");
    await sweep(16);
    expect(posts).toEqual([]);
    const next = await job(17);
    await sweep(30);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.text).toContain(`job-${next}\n`);
  });

  test("drop their claims once the jobs are too old to be found", async () => {
    await added(telegram, ["failed-jobs"]);
    await job(5);
    await sweep(15);
    await sweep(6 * 60);
    expect(await claims()).toHaveLength(1);
    await sweep(13 * 60);
    expect(await claims()).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  test("wait for the table's migration", async () => {
    const { id } = await added(telegram, ["long-wait"]);
    await db.run(sql`drop table chat_failed_job`);
    const response = await testing.call(
      env,
      `/chat-channels/${id}`,
      cookie,
      { alerts: ["failed-jobs"] },
      "PUT",
    );
    expect(response.status).toBe(200);
    await job(5);
    await sweep(15);
    expect(posts).toEqual([]);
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
