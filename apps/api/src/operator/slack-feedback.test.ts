import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { app } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import {
  handleReaction,
  postFeedback,
  slackNote,
  STATUS_REACTIONS,
  syncStatusReactions,
  verifySlackRequest,
} from "./slack-feedback.ts";

let env: Env;
const CHANNEL = "C0FEEDBACK";
const DONE = STATUS_REACTIONS.addressed;
const WONT = STATUS_REACTIONS.wont_fix;

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    SLACK_BOT_TOKEN: "xoxb-test",
    FEEDBACK_SLACK_CHANNEL: CHANNEL,
    SLACK_SIGNING_SECRET: "signing-secret",
  };
});

type Call = { method: string; body: Record<string, unknown> };

/** A fake Slack Web API: records calls and answers from `answers` by method. */
function fakeSlack(answers: Record<string, (body: Record<string, unknown>) => unknown> = {}) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const method = url.replace("https://slack.com/api/", "");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ method, body });
    const answer = answers[method]?.(body) ?? { ok: true };
    return Response.json(answer);
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

let seq = 0;

async function postedFeedback() {
  seq += 1;
  const db = createDb(env.DB);
  const id = `fb-slack-${seq}`;
  await db
    .insert(schema.feedback)
    .values({ id, category: "bug", summary: "It broke", source: "dashboard" });
  const ts = `1700000000.0000${seq}`;
  const slack = fakeSlack({ "chat.postMessage": () => ({ ok: true, channel: CHANNEL, ts }) });
  await postFeedback(
    { token: "xoxb-test", channel: CHANNEL },
    db,
    id,
    "New feedback",
    slack.fetcher,
  );
  expect(slack.calls).toEqual([
    {
      method: "chat.postMessage",
      body: expect.objectContaining({ channel: CHANNEL, text: "New feedback" }),
    },
  ]);
  return { id, ts };
}

async function status(id: string) {
  const [row] = await createDb(env.DB)
    .select()
    .from(schema.feedbackReview)
    .where(eq(schema.feedbackReview.feedbackId, id));
  return row ?? null;
}

const people = (operatorEmail: string) => ({
  "users.info": (body: Record<string, unknown>) =>
    body.user === "UBOT"
      ? { ok: true, user: { is_bot: true, profile: {} } }
      : body.user === "UOP"
        ? { ok: true, user: { profile: { email: operatorEmail.toUpperCase() } } }
        : { ok: true, user: { profile: { email: "someone@example.com" } } },
});

const reaction = (
  type: "reaction_added" | "reaction_removed",
  user: string,
  ts: string,
  name: string = DONE,
) => ({ type, user, reaction: name, item: { type: "message", channel: CHANNEL, ts } });

describe("✅ and 🚫 on a feedback ping", () => {
  test("an operator's ✅ marks it addressed; it opens again when the last ✅ comes off", async () => {
    const op = await testing.signInOperator(env);
    const { id, ts } = await postedFeedback();
    const db = createDb(env.DB);
    let left = 0;
    const slack = fakeSlack({
      ...people(op.user.email),
      "reactions.get": () => ({
        ok: true,
        message: { reactions: left ? [{ name: DONE, count: left }] : [] },
      }),
    });

    expect(
      await handleReaction(env, db, reaction("reaction_added", "UOP", ts), slack.fetcher),
    ).toBe("addressed");
    expect(await status(id)).toMatchObject({
      status: "addressed",
      note: slackNote("addressed"),
      operatorId: op.user.id,
    });

    // Another ✅ (here the bot's) is still on it: still addressed.
    left = 1;
    expect(
      await handleReaction(env, db, reaction("reaction_removed", "UOP", ts), slack.fetcher),
    ).toBe("unchanged");
    expect((await status(id))?.status).toBe("addressed");

    left = 0;
    expect(
      await handleReaction(env, db, reaction("reaction_removed", "UOP", ts), slack.fetcher),
    ).toBe("opened");
    expect(await status(id)).toBeNull();
    // Nothing of ours was taken off.
    expect(slack.calls.map((call) => call.method)).not.toContain("reactions.remove");
  });

  test("ignores people who aren't operators, bots, other emoji and other messages", async () => {
    await testing.signInOperator(env);
    const { id, ts } = await postedFeedback();
    const db = createDb(env.DB);
    const slack = fakeSlack(people("nobody@example.org"));
    expect(
      await handleReaction(env, db, reaction("reaction_added", "USOMEONE", ts), slack.fetcher),
    ).toBe("not_operator");
    expect(
      await handleReaction(env, db, reaction("reaction_added", "UBOT", ts), slack.fetcher),
    ).toBe("not_operator");
    expect(
      await handleReaction(env, db, reaction("reaction_added", "UOP", ts, "eyes"), slack.fetcher),
    ).toBe("ignored");
    expect(
      await handleReaction(env, db, reaction("reaction_added", "UOP", "1.2"), slack.fetcher),
    ).toBe("not_feedback");
    expect(await status(id)).toBeNull();
  });

  test("🚫 marks it won't fix; what's left decides the status when one comes off", async () => {
    const op = await testing.signInOperator(env);
    const { id, ts } = await postedFeedback();
    const db = createDb(env.DB);
    let left: { name: string; count: number }[] = [];
    const slack = fakeSlack({
      ...people(op.user.email),
      "reactions.get": () => ({ ok: true, message: { reactions: left } }),
    });
    const react = (type: "reaction_added" | "reaction_removed", name: string) =>
      handleReaction(env, db, reaction(type, "UOP", ts, name), slack.fetcher);

    expect(await react("reaction_added", WONT)).toBe("wont_fix");
    expect(await status(id)).toMatchObject({ status: "wont_fix", note: slackNote("wont_fix") });
    expect(await react("reaction_added", DONE)).toBe("addressed");

    // The ✅ comes off and a 🚫 is still there: back to won't fix.
    left = [{ name: WONT, count: 1 }];
    expect(await react("reaction_removed", DONE)).toBe("wont_fix");
    left = [];
    expect(await react("reaction_removed", WONT)).toBe("opened");
    expect(await status(id)).toBeNull();
  });

  test("set_feedback_status puts the bot's emoji on to match and takes the other off", async () => {
    const { id } = await postedFeedback();
    const db = createDb(env.DB);
    const slack = fakeSlack({ "reactions.remove": () => ({ ok: false, error: "no_reaction" }) });
    const calls = () =>
      slack.calls
        .splice(0)
        .map((call) => `${call.method} ${String(call.body.name)}`)
        .sort();

    await syncStatusReactions(env, db, [id, "fb-never-posted"], "addressed", slack.fetcher);
    expect(calls()).toEqual([`reactions.add ${DONE}`, `reactions.remove ${WONT}`]);
    await syncStatusReactions(env, db, [id], "wont_fix", slack.fetcher);
    expect(calls()).toEqual([`reactions.add ${WONT}`, `reactions.remove ${DONE}`]);
    await syncStatusReactions(env, db, [id], "open", slack.fetcher);
    expect(calls()).toEqual([`reactions.remove ${WONT}`, `reactions.remove ${DONE}`]);

    // Without the bot set up, nothing is sent.
    const off = fakeSlack();
    await syncStatusReactions(
      { ...env, SLACK_BOT_TOKEN: undefined },
      db,
      [id],
      "addressed",
      off.fetcher,
    );
    expect(off.calls).toEqual([]);
  });
});

async function sign(body: string, at = Math.floor(Date.now() / 1000), secret = "signing-secret") {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${at}:${body}`));
  const hex = [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { timestamp: String(at), signature: `v0=${hex}` };
}

describe("Slack request signatures", () => {
  test("accepts Slack's signature and refuses a wrong, missing or old one", async () => {
    const body = '{"type":"event_callback"}';
    const good = await sign(body);
    expect(await verifySlackRequest("signing-secret", body, good.timestamp, good.signature)).toBe(
      true,
    );
    expect(await verifySlackRequest("other", body, good.timestamp, good.signature)).toBe(false);
    expect(
      await verifySlackRequest("signing-secret", `${body} `, good.timestamp, good.signature),
    ).toBe(false);
    expect(await verifySlackRequest("signing-secret", body, undefined, good.signature)).toBe(false);
    const old = await sign(body, Math.floor(Date.now() / 1000) - 600);
    expect(await verifySlackRequest("signing-secret", body, old.timestamp, old.signature)).toBe(
      false,
    );
  });

  test("POST /api/slack/events answers Slack's URL check and refuses unsigned requests", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "abc" });
    const { timestamp, signature } = await sign(body);
    const headers = {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    };
    const ok = await app.request("/api/slack/events", { method: "POST", body, headers }, env);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ challenge: "abc" });

    const forged = await app.request(
      "/api/slack/events",
      {
        method: "POST",
        body,
        headers: { ...headers, "x-slack-signature": `v0=${"0".repeat(64)}` },
      },
      env,
    );
    expect(forged.status).toBe(403);
  });
});
