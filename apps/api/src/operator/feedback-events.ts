/**
 * New feedback as an MCP event stream (`feedback.received`, served by apps/ops for the Events
 * extension). A cursor is a position in the feedback table: the newest feedback a client has
 * seen, by when it was sent and then its id. It covers all feedback, while what's returned leaves
 * out operators and test accounts like the Slack ping and list_feedback do.
 */
import { and, asc, desc, eq, gt, or } from "drizzle-orm";
import { schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { parseGithubIds, testAccounts } from "./operator-pings.ts";

interface Position {
  at: number;
  id: string;
}

/** The opaque cursor for a position. */
export function feedbackCursor(position: Position) {
  return btoa(JSON.stringify([position.at, position.id]))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The position a cursor names, or null when it isn't one of ours. */
export function parseFeedbackCursor(cursor: string): Position | null {
  try {
    const [at, id] = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/"))) as unknown[];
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
 * Feedback sent after the cursor, oldest first, with the cursor after the last one returned.
 * `truncated` when maxAgeMs moved the start later than the cursor; `hasMore` when a full page came
 * back and more is waiting.
 */
export async function feedbackEvents(env: Env, db: Db, query: FeedbackEventsQuery) {
  const { feedback: fb, user } = schema;
  const now = query.now ?? Date.now();
  if (!query.after) {
    const [latest] = await db
      .select({ at: fb.createdAt, id: fb.id })
      .from(fb)
      .orderBy(desc(fb.createdAt), desc(fb.id))
      .limit(1);
    const position = latest ? { at: latest.at.getTime(), id: latest.id } : { at: now, id: "" };
    return { events: [], cursor: feedbackCursor(position), truncated: false, hasMore: false };
  }
  let after = query.after;
  let truncated = false;
  if (query.maxAgeMs !== undefined && after.at < now - query.maxAgeMs) {
    after = { at: now - query.maxAgeMs, id: "" };
    truncated = true;
  }
  const testUsers = [
    ...(await testAccounts(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS))).users,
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
      userId: fb.userId,
      role: user.role,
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
        or(gt(fb.createdAt, since), and(eq(fb.createdAt, since), gt(fb.id, after.id))),
        query.source && eq(fb.source, query.source),
      ),
    )
    .orderBy(asc(fb.createdAt), asc(fb.id))
    .limit(query.limit + 1);
  const hasMore = rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const cursor = feedbackCursor(last ? { at: last.createdAt.getTime(), id: last.id } : after);
  // Operators and test accounts are skipped here rather than in the query, so the cursor still
  // moves past them.
  const events = page
    .filter(
      (row) => row.role !== "operator" && !(row.userId !== null && testUsers.includes(row.userId)),
    )
    .map((row) => ({
      // The position after this one, for push and webhook deliveries.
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
