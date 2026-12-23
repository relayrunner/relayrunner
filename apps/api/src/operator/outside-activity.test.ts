import type { OutsideActivity, WebhookMessage } from "@relayrunner/github-webhooks";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { processWebhook } from "../ingest/webhook-queue.ts";
import * as testing from "../testing.ts";
import { handleOperatorPingBatch } from "./operator-pings.ts";
import { outsideActivityText } from "./outside-activity.ts";
import type { OperatorPingMessage } from "./ping-queue.ts";

let env: Env;

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    SLACK_BOT_TOKEN: "xoxb-test",
    GITHUB_SLACK_CHANNEL: "C0GITHUB",
    OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/ops",
  };
});

const activity = (over: Partial<OutsideActivity> = {}): OutsideActivity => ({
  did: "commented",
  author: { id: 987_654, login: "octo" },
  on: "issue",
  number: 12,
  title: "Support <b>scale sets</b>",
  url: "https://github.com/acme/app/issues/12#issuecomment-1",
  body: "<!-- template -->\nIs there a reason not to?\n\nI can & will help.",
  reviewState: null,
  ...over,
});

/** Runs one ping through the queue consumer, with Slack's bot API answering `answer`. */
async function deliver(deliveryId: string, answer: object = { ok: true }) {
  const fetcher = vi.fn(async (url: string, _init: RequestInit) =>
    url.startsWith("https://slack.com/") ? Response.json(answer) : new Response("ok"),
  );
  const ack = vi.fn();
  const body: OperatorPingMessage = {
    kind: "outside_activity",
    deliveryId,
    repo: "acme/app",
    activity: activity(),
  };
  const messages = [
    { id: deliveryId, timestamp: new Date(), attempts: 1, body, ack, retry: vi.fn() },
  ];
  await handleOperatorPingBatch(
    {
      queue: "relayrunner-operator-pings",
      messages,
    } as unknown as MessageBatch<OperatorPingMessage>,
    env,
    Date.now(),
    fetcher as never,
  );
  const calls = fetcher.mock.calls.map(([url, init]) => ({
    url,
    body: JSON.parse(String(init.body)) as { text: string; channel?: string },
  }));
  return { calls, ack };
}

describe("outside activity", () => {
  test("posts to its own channel once, escaped and without HTML comments", async () => {
    const { calls, ack } = await deliver("once");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "https://slack.com/api/chat.postMessage",
      body: { channel: "C0GITHUB" },
    });
    expect(calls[0]!.body.text).toBe(
      ":speech_balloon: *<https://github.com/octo|octo>* commented on issue <https://github.com/acme/app/issues/12#issuecomment-1|acme/app#12>: Support &lt;b&gt;scale sets&lt;/b&gt;\n> Is there a reason not to?\n> I can &amp; will help.",
    );
    expect(ack).toHaveBeenCalledOnce();
    expect((await deliver("once")).calls).toHaveLength(0);
  });

  test("goes to the ops Slack when the bot can't post", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { calls, ack } = await deliver("fallback", { ok: false, error: "not_in_channel" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://slack.com/api/chat.postMessage",
      "https://hooks.slack.com/ops",
    ]);
    expect(ack).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  test("words pull requests and reviews, and leaves out operators", async () => {
    const db = createDb(env.DB);
    const pr = { on: "pull_request", body: "", title: "Fix it" } as const;
    expect(await outsideActivityText(db, "acme/app", activity({ ...pr, did: "opened" }))).toContain(
      "* opened PR <",
    );
    const review = activity({ ...pr, did: "reviewed", reviewState: "changes_requested" });
    expect(await outsideActivityText(db, "acme/app", review)).toContain("requested changes on PR");
    const operator = await testing.signInOperator(env);
    const author = { id: operator.githubId, login: "boss" };
    expect(await outsideActivityText(db, "acme/app", activity({ author }))).toBeNull();
  });

  test("the webhook consumer hands it to the pings", async () => {
    const message: WebhookMessage = {
      app: "org",
      event: "outside_activity",
      deliveryId: "d-1",
      action: "created",
      installationId: null,
      receivedAt: new Date().toISOString(),
      repository: { id: 1, fullName: "acme/app" },
      activity: activity(),
    };
    expect(await processWebhook(env, message)).toEqual({ handler: "outside_activity" });
  });
});
