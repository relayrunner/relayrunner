/**
 * Feedback pings as messages from the RelayRunner Ops Slack bot, kept in step with where each piece
 * of feedback stands:
 *
 * - The operator-pings queue posts each new piece of feedback with chat.postMessage and saves which
 *   message it became (feedback_slack_message).
 * - An operator adding ✅ to that message marks the feedback addressed. It stays addressed while
 *   any ✅ is left on the message (the bot's included) and opens again when the last one comes off (Slack's Events API → POST /api/slack/events, routes/slack.ts).
 * - set_feedback_status (the ops MCP server) adds the bot's ✅ when feedback is addressed and takes
 *   it back otherwise.
 *
 * Off unless SLACK_BOT_TOKEN and FEEDBACK_SLACK_CHANNEL are set; feedback then goes through the
 * incoming webhook as before (notify.ts). Setup: apps/ops/README.md.
 */
import { and, eq, inArray } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { type FeedbackStatus, setFeedbackStatus } from "./feedback-review.ts";

/** The reaction that means addressed: ✅. */
export const DONE_REACTION = "white_check_mark";

/** The note an addressed-in-Slack record carries. */
export const SLACK_NOTE = "✅ in Slack";

type BotEnv = Pick<Env, "SLACK_BOT_TOKEN" | "FEEDBACK_SLACK_CHANNEL">;

/** The bot and the channel it posts feedback to, or null when either isn't set. */
export function feedbackBot(env: BotEnv) {
  const { SLACK_BOT_TOKEN: token, FEEDBACK_SLACK_CHANNEL: channel } = env;
  return token && channel ? { token, channel } : null;
}

type SlackAnswer = { ok: boolean; error?: string } & Record<string, unknown>;

/**
 * Calls a Slack Web API method with the bot token. Throws when Slack answers not ok, unless the
 * error is one of `fine` (such as `already_reacted`).
 */
export async function slackApi(
  token: string,
  method: string,
  body: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
  fine: string[] = [],
): Promise<SlackAnswer> {
  const response = await fetcher(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`slack ${method} answered ${response.status}`);
  const answer = (await response.json()) as SlackAnswer;
  if (!answer.ok && !fine.includes(answer.error ?? "")) {
    throw new Error(`slack ${method} failed: ${answer.error ?? "unknown"}`);
  }
  return answer;
}

/** Posts a feedback ping as the bot and remembers which message it became. Throws on a failed post. */
export async function postFeedback(
  bot: { token: string; channel: string },
  db: Db,
  feedbackId: string,
  text: string,
  fetcher: typeof fetch = fetch,
) {
  const answer = await slackApi(
    bot.token,
    "chat.postMessage",
    { channel: bot.channel, text, unfurl_links: false, unfurl_media: false },
    fetcher,
  );
  const channel = typeof answer.channel === "string" ? answer.channel : bot.channel;
  const ts = String(answer.ts);
  await db
    .insert(schema.feedbackSlackMessage)
    .values({ feedbackId, channel, ts })
    .onConflictDoUpdate({ target: schema.feedbackSlackMessage.feedbackId, set: { channel, ts } });
}

/**
 * Puts the bot's ✅ on the Slack messages of feedback just marked addressed, and takes it off those
 * marked anything else. Feedback that wasn't posted by the bot is skipped. Never throws: the status
 * is already saved, and a missing ✅ is only cosmetic.
 */
export async function syncDoneReactions(
  env: BotEnv,
  db: Db,
  ids: string[],
  status: FeedbackStatus,
  fetcher: typeof fetch = fetch,
) {
  const bot = feedbackBot(env);
  if (!bot || !ids.length) return;
  const messages = await db
    .select()
    .from(schema.feedbackSlackMessage)
    .where(inArray(schema.feedbackSlackMessage.feedbackId, ids));
  await Promise.all(
    messages.map((message) => setBotDone(bot.token, message, status === "addressed", fetcher)),
  );
}

async function setBotDone(
  token: string,
  message: { feedbackId: string; channel: string; ts: string },
  done: boolean,
  fetcher: typeof fetch,
) {
  try {
    await slackApi(
      token,
      done ? "reactions.add" : "reactions.remove",
      { channel: message.channel, timestamp: message.ts, name: DONE_REACTION },
      fetcher,
      done ? ["already_reacted"] : ["no_reaction"],
    );
  } catch (error) {
    log.warn("feedback.slack_reaction_failed", "feedback ✅ not updated in Slack", {
      feedbackId: message.feedbackId,
      done,
      error,
    });
  }
}

const enc = new TextEncoder();

/**
 * Whether a request really came from Slack: `v0=` HMAC-SHA256 of `v0:<timestamp>:<body>` with the
 * signing secret, sent within five minutes of now.
 * https://docs.slack.dev/authentication/verifying-requests-from-slack
 */
export async function verifySlackRequest(
  secret: string,
  body: string,
  timestamp: string | undefined,
  signature: string | undefined,
  now = Date.now(),
) {
  if (!timestamp || !signature?.startsWith("v0=")) return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(now / 1000 - seconds) > 300) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const hex = signature.slice(3);
  if (!/^[0-9a-f]{64}$/.test(hex)) return false;
  const bytes = new Uint8Array(hex.match(/../g)!.map((pair) => parseInt(pair, 16)));
  return crypto.subtle.verify("HMAC", key, bytes, enc.encode(`v0:${timestamp}:${body}`));
}

type ReactionEvent = {
  type: "reaction_added" | "reaction_removed";
  user: string;
  reaction: string;
  item: { type: string; channel?: string; ts?: string };
};

/** What a reaction event did, for logs and tests. */
export type ReactionOutcome =
  | "ignored"
  | "not_feedback"
  | "not_operator"
  | "addressed"
  | "opened"
  | "unchanged";

/**
 * Applies a ✅ added to or taken off a feedback message: added marks it addressed; taking off the
 * last ✅ opens it again. Only operators count: the Slack person's
 * email must be a RelayRunner operator's. Bots (our own ✅ included) are ignored.
 */
export async function handleReaction(
  env: BotEnv,
  db: Db,
  event: ReactionEvent,
  fetcher: typeof fetch = fetch,
): Promise<ReactionOutcome> {
  const bot = feedbackBot(env);
  const { channel, ts } = event.item;
  if (!bot || event.reaction !== DONE_REACTION || event.item.type !== "message" || !channel || !ts)
    return "ignored";
  const { feedbackSlackMessage: messages, feedbackReview: review } = schema;
  const [message] = await db
    .select({ feedbackId: messages.feedbackId, status: review.status })
    .from(messages)
    .leftJoin(review, eq(review.feedbackId, messages.feedbackId))
    .where(and(eq(messages.channel, channel), eq(messages.ts, ts)))
    .limit(1);
  if (!message) return "not_feedback";

  const operatorId = await slackOperator(bot.token, db, event.user, fetcher);
  if (!operatorId) return "not_operator";

  const status = message.status ?? "open";
  if (event.type === "reaction_added") {
    if (status === "addressed") return "unchanged";
    await setFeedbackStatus(db, [message.feedbackId], {
      status: "addressed",
      note: SLACK_NOTE,
      operatorId,
    });
    return "addressed";
  }
  // Still done while any ✅ is left on the message, the bot's included.
  if (status !== "addressed" || (await doneReactions(bot.token, channel, ts, fetcher)) > 0)
    return "unchanged";
  await setFeedbackStatus(db, [message.feedbackId], { status: "open", note: null, operatorId });
  return "opened";
}

/** How many ✅ a message has, from anyone. */
async function doneReactions(token: string, channel: string, ts: string, fetcher: typeof fetch) {
  const answer = await slackApi(token, "reactions.get", { channel, timestamp: ts }, fetcher);
  const reactions =
    (answer.message as { reactions?: { name: string; count: number }[] } | undefined)?.reactions ??
    [];
  return reactions.find((reaction) => reaction.name === DONE_REACTION)?.count ?? 0;
}

/** The operator a Slack person is, by email, or null for a bot or anyone who isn't one. */
async function slackOperator(token: string, db: Db, slackUser: string, fetcher: typeof fetch) {
  const answer = await slackApi(token, "users.info", { user: slackUser }, fetcher);
  const person = answer.user as
    | { is_bot?: boolean; deleted?: boolean; profile?: { email?: string } }
    | undefined;
  const email = person?.profile?.email?.toLowerCase();
  if (!person || person.is_bot || person.deleted || !email) return null;
  // Few operators: compare emails without relying on how they were cased at sign-up.
  const operators = await db
    .select({ id: schema.user.id, email: schema.user.email })
    .from(schema.user)
    .where(eq(schema.user.role, "operator"));
  return operators.find((row) => row.email.toLowerCase() === email)?.id ?? null;
}
