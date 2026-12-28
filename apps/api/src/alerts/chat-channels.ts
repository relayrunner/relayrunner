/**
 * The chats a workspace posts its alerts to besides email (Settings › Notifications): a Telegram
 * chat through the workspace's own bot, or a Slack or Discord channel through its webhook. Each
 * picks the kinds of alert it gets. An alert goes to a chat when its email goes out, once per chat
 * whoever is an owner or admin, and a chat that doesn't take it never holds up the emails.
 *
 * Bot tokens and webhooks are sealed like provider tokens and never come back out. Adding a chat
 * posts to it first, so a wrong one isn't saved. A chat that takes nothing for days pauses, and its
 * workspace hears about it (src/operator/integration-issues.ts). An owner or admin can pause one too.
 * Either way, a test that arrives starts it again.
 */
import {
  CHAT_ALERT_IDS,
  CHAT_NAMES,
  type ChatAlert,
  type ChatKind,
} from "@relayrunner/email/catalog";
import { AppError } from "@relayrunner/errors";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { valuesOf } from "../db/values.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { openToken, sealToken } from "../providers/connections/provider-tokens.ts";
import { DAY_MS, iso } from "../time.ts";
import {
  type ChatResult,
  type ChatTarget,
  postToChat,
  readTarget,
  targetHint,
} from "./chat-send.ts";
import { claimFailedJobs } from "./failed-job-claims.ts";

/** The additional data a target is sealed with, so it can't be opened from another column. */
export const CHAT_PURPOSE = "chat-channel";
const MAX_CHANNELS = 5;
// A chat that has only failed for this long pauses, like a telemetry export (telemetry/otlp.ts).
const FAILING_DAYS = 3;

const table = schema.chatChannel;
export type ChatChannel = typeof table.$inferSelect;

export type ChatChannelView = {
  id: string;
  kind: ChatKind;
  hint: string;
  alerts: ChatAlert[];
  lastSentAt: string | null;
  error: string | null;
  /** When it stopped posting: someone paused it, or it failed for days. */
  pausedAt: string | null;
};

const present = (row: ChatChannel): ChatChannelView => ({
  id: row.id,
  kind: row.kind,
  hint: row.hint,
  alerts: row.alerts,
  lastSentAt: iso(row.lastSentAt),
  error: row.error,
  pausedAt: iso(row.pausedAt),
});

/** The rows `where` matches, or none before the table's migration. */
export async function chatChannels(db: Db, where: ReturnType<typeof sql>): Promise<ChatChannel[]> {
  try {
    return await db.select().from(table).where(where).orderBy(table.createdAt, table.id);
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

const own = (workspaceId: string, id: string) =>
  and(eq(table.workspaceId, workspaceId), eq(table.id, id));

export async function listChatChannels(db: Db, workspaceId: string) {
  return (await chatChannels(db, sql`${table.workspaceId} = ${workspaceId}`)).map(present);
}

// In the catalog's order, each once.
const inOrder = (alerts: ChatAlert[]) => CHAT_ALERT_IDS.filter((id) => alerts.includes(id));

export async function addChatChannel(
  env: Env,
  db: Db,
  workspace: { id: string; name: string },
  userId: string,
  input: { target: ChatTarget; alerts: ChatAlert[] },
): Promise<ChatChannelView> {
  const read = readTarget(input.target);
  if ("problem" in read) throw new AppError("CHAT_CHANNEL_INVALID", { message: read.problem });
  const { target } = read;
  const [used] = await db
    .select({ n: count() })
    .from(table)
    .where(eq(table.workspaceId, workspace.id));
  if ((used?.n ?? 0) >= MAX_CHANNELS) throw new AppError("CHAT_CHANNEL_LIMIT");
  // Before posting, so a workspace whose secrets can't be saved doesn't hear that it worked.
  const sealed = await sealToken(env, workspace.id, CHAT_PURPOSE, JSON.stringify(target));
  const sent = await postToChat(
    target,
    `${workspace.name}'s RelayRunner alerts will show up here.`,
  );
  if (!sent.ok) throw new AppError("CHAT_CHANNEL_REFUSED", { message: sent.error });
  const id = crypto.randomUUID();
  const now = Date.now();
  // Counted again as it's saved, in one statement, so chats added at the same moment can't pass the
  // limit together.
  await db.run(sql`
    insert into ${table}
      (id, workspace_id, kind, target, hint, alerts, created_by, last_sent_at, created_at, updated_at)
    select ${id}, ${workspace.id}, ${target.kind}, ${sealed}, ${sent.chat ?? targetHint(target)},
      ${JSON.stringify(inOrder(input.alerts))}, ${userId}, ${now}, ${now}, ${now}
    where (select count(*) from ${table} where ${table.workspaceId} = ${workspace.id})
      < ${MAX_CHANNELS}`);
  const [row] = await chatChannels(db, sql`${own(workspace.id, id)}`);
  if (!row) throw new AppError("CHAT_CHANNEL_LIMIT");
  return present(row);
}

async function find(db: Db, workspaceId: string, id: string) {
  const [row] = await chatChannels(db, sql`${own(workspaceId, id)}`);
  if (!row) throw new AppError("CHAT_CHANNEL_NOT_FOUND");
  return row;
}

/** Changes which alerts a chat gets. Answers whether that changed anything, for Activity. */
export async function setChatAlerts(db: Db, workspaceId: string, id: string, alerts: ChatAlert[]) {
  const before = await find(db, workspaceId, id);
  const next = inOrder(alerts);
  // Turned on, failed jobs start from now: the earlier ones count as told.
  if (next.includes("failed-jobs") && !before.alerts.includes("failed-jobs"))
    await claimFailedJobs(db, before, Date.now());
  const [row] = await db
    .update(table)
    .set({ alerts: next })
    .where(own(workspaceId, id))
    .returning();
  if (!row) throw new AppError("CHAT_CHANNEL_NOT_FOUND");
  return { channel: present(row), changed: next.join() !== before.alerts.join() };
}

export async function removeChatChannel(db: Db, workspaceId: string, id: string) {
  const [row] = await db.delete(table).where(own(workspaceId, id)).returning({ kind: table.kind });
  if (!row) throw new AppError("CHAT_CHANNEL_NOT_FOUND");
  return row.kind;
}

/**
 * Stops posting to a chat until a test starts it again. Its failures are forgotten, so only a chat
 * that paused over them counts as a problem. Answers whether it was still on, for Activity.
 */
export async function pauseChatChannel(db: Db, workspaceId: string, id: string) {
  const [paused] = await db
    .update(table)
    .set({ pausedAt: new Date(), error: null, failingSince: null })
    .where(and(own(workspaceId, id), isNull(table.pausedAt)))
    .returning();
  return {
    channel: present(paused ?? (await find(db, workspaceId, id))),
    changed: Boolean(paused),
  };
}

/**
 * Posts a test message to a saved chat. One that arrives starts a paused chat again, which `resumed`
 * says.
 */
export async function testChatChannel(
  env: Env,
  db: Db,
  workspace: { id: string; name: string },
  id: string,
) {
  const row = await find(db, workspace.id, id);
  const sent = await sendToChannel(
    env,
    db,
    row,
    `A test from ${workspace.name} on RelayRunner.`,
    true,
  );
  const channel = present(await find(db, workspace.id, id));
  return { sent, channel, resumed: Boolean(row.pausedAt) && !channel.pausedAt };
}

/** Posts to a saved chat and notes how it went. Never throws: an alert's email still goes out. */
export async function sendToChannel(
  env: Env,
  db: Db,
  row: ChatChannel,
  text: string,
  isTest = false,
): Promise<ChatResult> {
  try {
    const target = JSON.parse(
      await openToken(env, row.workspaceId, CHAT_PURPOSE, row.target),
    ) as ChatTarget;
    const sent = await postToChat(target, text);
    // The message is out by now, so a note that can't be saved doesn't count as a failed send.
    await recordPost(db, row.id, sent, isTest).catch((error) =>
      log.error("chat.failed", "couldn't note how a post to a chat went", {
        workspaceId: row.workspaceId,
        channelId: row.id,
        error,
      }),
    );
    if (!sent.ok)
      log.warn("chat.not_sent", "a chat didn't take an alert", {
        workspaceId: row.workspaceId,
        channelId: row.id,
        kind: row.kind,
        error: sent.error,
      });
    return sent;
  } catch (error) {
    log.error("chat.failed", "couldn't post an alert to a chat", {
      workspaceId: row.workspaceId,
      channelId: row.id,
      error,
    });
    return { ok: false, error: `Couldn't send to ${CHAT_NAMES[row.kind]}.` };
  }
}

/**
 * Notes how a post went, and pauses a chat nothing has reached for FAILING_DAYS. Alerts can be days
 * apart, so unlike an export's, a gap between two failures doesn't start the count over: only a
 * message that arrives does. Only a test starts a paused chat again: an alert that was on its way when
 * someone paused the chat changes nothing.
 */
async function recordPost(db: Db, id: string, sent: ChatResult, isTest: boolean) {
  const now = Date.now();
  const since = sql`coalesce(${table.failingSince}, ${now})`;
  const stale = sql`${since} <= ${now - FAILING_DAYS * DAY_MS}`;
  await db
    .update(table)
    .set(
      sent.ok
        ? {
            lastSentAt: new Date(now),
            error: null,
            failingSince: null,
            pausedAt: null,
            // A Telegram chat can be renamed.
            ...(sent.chat && { hint: sent.chat }),
          }
        : {
            error: sent.error,
            failingSince: since,
            pausedAt: sql`case when ${table.pausedAt} is null and ${stale} then ${now} else ${table.pausedAt} end`,
          },
    )
    .where(and(eq(table.id, id), isTest ? undefined : isNull(table.pausedAt)));
}

/** An alert in words, as its email says it, for the kind it falls under. */
export type ChatItem = {
  alert: ChatAlert;
  title: string;
  body: string;
  url: string;
  label: string;
};

/** Posts each workspace's alerts to its chats: one message per chat, with the alerts it takes. */
export async function postAlerts(
  env: Env,
  db: Db,
  due: Map<string, { name: string; items: ChatItem[] }>,
) {
  if (!due.size) return;
  const rows = await chatChannels(
    db,
    sql`${inArray(table.workspaceId, valuesOf([...due.keys()]))} and ${isNull(table.pausedAt)}`,
  );
  await Promise.all(
    rows.map(async (row) => {
      const { name, items } = due.get(row.workspaceId)!;
      const wanted = items.filter(({ alert }) => row.alerts.includes(alert));
      if (wanted.length) await sendToChannel(env, db, row, alertText(name, wanted));
    }),
  );
}

export const alertText = (workspace: string, items: ChatItem[]) =>
  items
    .map(({ title, body, url, label }) => `[${workspace}] ${title}\n${body}\n${label}: ${url}`)
    .join("\n\n");
