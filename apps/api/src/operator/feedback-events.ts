/**
 * New feedback as an MCP event stream (`feedback.received`, served by apps/ops for the Events
 * extension). A cursor is a position in the feedback table: the newest feedback a client has
 * seen, by when it was sent and then its id. Operators' and test accounts' feedback is left out,
 * like the Slack ping and list_feedback do.
 */
import { and, asc, desc, eq, gt, gte, isNull, ne, notInArray, or } from "drizzle-orm";
import { base64url, fromBase64url } from "../base64url.ts";
import { schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { parseGithubIds, testUserIds } from "./test-accounts.ts";

interface Position {
  at: number;
  id: string;
}

/** The opaque cursor for a position. */
export function feedbackCursor(position: Position) {
  return base64url(new TextEncoder().encode(JSON.stringify([position.at, position.id])));
}

/** The position a cursor names, or null when it isn't one of ours. */
export function parseFeedbackCursor(cursor: string): Position | null {
  try {
    const [at, id] = JSON.parse(new TextDecoder().decode(fromBase64url(cursor))) as unknown[];
    if (typeof at !== "number" || !Number.isFinite(at) || typeof id !== "string") return null;
    return { at, id };
  } catch {
    return null;
  }
}

export interface FeedbackEventsQuery {
  /** Where the client is. Null starts from now: no events, and a cursor for the next call. */
  after: Position | null;
  /** Don't replay feedback older than this. */
  maxAgeMs?: number;
  source?: (typeof schema.feedback.source.enumValues)[number];
  limit: number;
  now?: number;
}

/**
 * Where reading starts. A null `after` starts from now: the latest feedback, so nothing is
 * replayed. Otherwise `after`, or now - maxAgeMs when that's later (`truncated`).
 */
export async function feedbackStart(
  db: Db,
  after: Position | null,
  maxAgeMs?: number,
  now = Date.now(),
): Promise<{ position: Position; truncated: boolean }> {
  if (!after) {
    const fb = schema.feedback;
    const [latest] = await db
      .select({ at: fb.createdAt, id: fb.id })
      .from(fb)
      .orderBy(desc(fb.createdAt), desc(fb.id))
      .limit(1);
    return {
      position: latest ? { at: latest.at.getTime(), id: latest.id } : { at: now, id: "" },
      truncated: false,
    };
  }
  if (maxAgeMs !== undefined && after.at < now - maxAgeMs)
    return { position: { at: now - maxAgeMs, id: "" }, truncated: true };
  return { position: after, truncated: false };
}

/**
 * Feedback sent after the cursor, oldest first, with the cursor after the last one returned.
 * `truncated` when maxAgeMs moved the start later than the cursor; `hasMore` when a full page came
 * back and more is waiting.
 */
export async function feedbackEvents(env: Env, db: Db, query: FeedbackEventsQuery) {
  const { feedback: fb, user } = schema;
  const { position: after, truncated } = await feedbackStart(
    db,
    query.after,
    query.maxAgeMs,
    query.now,
  );
  if (!query.after) return { events: [], cursor: feedbackCursor(after), truncated, hasMore: false };
  const testUsers = [
    ...(await testUserIds(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS))),
  ];
  const since = new Date(after.at);
  const rows = await db
    .select({
      id: fb.id,
      createdAt: fb.createdAt,
      source: fb.source,
      category: fb.category,
      summary: fb.summary,
      tool: fb.tool,
      page: fb.page,
      workspaceId: fb.workspaceId,
      workspaceName: schema.workspace.name,
      agent: schema.oauthClient.name,
    })
    .from(fb)
    .leftJoin(user, eq(user.id, fb.userId))
    .leftJoin(schema.workspace, eq(schema.workspace.id, fb.workspaceId))
    .leftJoin(schema.oauthClient, eq(schema.oauthClient.clientId, fb.clientId))
    .where(
      and(
        // A range on the created_at index, then the tie-break on id.
        gte(fb.createdAt, since),
        or(gt(fb.createdAt, since), gt(fb.id, after.id)),
        query.source && eq(fb.source, query.source),
        // Anonymous crash reports have no user, so no role either.
        or(isNull(user.role), ne(user.role, "operator")),
        testUsers.length ? or(isNull(fb.userId), notInArray(fb.userId, testUsers)) : undefined,
      ),
    )
    .orderBy(asc(fb.createdAt), asc(fb.id))
    .limit(query.limit + 1);
  const hasMore = rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const cursor = feedbackCursor(last ? { at: last.createdAt.getTime(), id: last.id } : after);
  const events = page.map((row) => ({
    // The position after this one, for push deliveries.
    cursor: feedbackCursor({ at: row.createdAt.getTime(), id: row.id }),
    id: row.id,
    at: row.createdAt.toISOString(),
    source: row.source,
    category: row.category,
    summary: row.summary,
    tool: row.tool,
    page: row.page,
    agent: row.agent,
    workspace: row.workspaceId ? { id: row.workspaceId, name: row.workspaceName } : null,
  }));
  return { events, cursor, truncated, hasMore };
}
