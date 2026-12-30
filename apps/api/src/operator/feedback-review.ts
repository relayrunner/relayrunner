/**
 * Feedback for operators to review (the operator MCP server's list_feedback and
 * set_feedback_status): what people and agents sent through routes/feedback.ts, and where each
 * piece stands in feedback_review. The status is for our own records; the sender is never told.
 * Writing to a sender is its own explicit action (feedback-reply.ts).
 */
import { and, desc, eq, gte, inArray, isNull, lt, ne, notInArray, or } from "drizzle-orm";
import type { SQLiteSelect } from "drizzle-orm/sqlite-core";
import { isMissingTable, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { githubUsers, type TokenSource } from "./github-users.ts";
import { iso } from "../time.ts";
import { parseGithubIds, testUserIds } from "./test-accounts.ts";

export const FEEDBACK_STATUSES = schema.feedbackReview.status.enumValues;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

// A long message (a crash report's stack) is cut in the list, so a page of feedback fits in an
// agent's tool result. The email has all of it.
const DETAILS_CHARS = 600;

export interface FeedbackFilter {
  since?: Date;
  until?: Date;
  source?: (typeof schema.feedback.source.enumValues)[number];
  workspace?: string;
  status?: FeedbackStatus;
  /** Include operators' and test accounts' feedback, which is mostly testing. */
  operators: boolean;
  limit: number;
}

/**
 * Feedback newest first, with who sent it, from which workspace, agent or machine, and its review
 * status. Like the Slack ping, it leaves out operators and test accounts unless asked.
 */
export async function listFeedback(
  env: Env,
  db: Db,
  filter: FeedbackFilter,
  githubToken: TokenSource,
) {
  const { feedback: fb, feedbackEmail, feedbackReview: review, user } = schema;
  const testUsers = filter.operators
    ? []
    : [...(await testUserIds(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS)))];
  const conditions = [
    filter.since && gte(fb.createdAt, filter.since),
    filter.until && lt(fb.createdAt, filter.until),
    filter.source && eq(fb.source, filter.source),
    filter.workspace ? eq(fb.workspaceId, filter.workspace) : undefined,
    // Anonymous crash reports have no user, so no role either.
    filter.operators ? undefined : or(isNull(user.role), ne(user.role, "operator")),
    testUsers.length ? or(isNull(fb.userId), notInArray(fb.userId, testUsers)) : undefined,
  ];
  const base = {
    id: fb.id,
    createdAt: fb.createdAt,
    source: fb.source,
    category: fb.category,
    summary: fb.summary,
    details: fb.details,
    tool: fb.tool,
    page: fb.page,
    agent: schema.oauthClient.name,
    machine: schema.machine.name,
    userId: fb.userId,
    email: user.email,
    name: user.name,
    workspaceId: fb.workspaceId,
    workspaceName: schema.workspace.name,
  };
  // Who sent it, from where: the same joins with or without the review.
  const joined = <T extends SQLiteSelect>(query: T) =>
    query
      .leftJoin(user, eq(user.id, fb.userId))
      .leftJoin(schema.workspace, eq(schema.workspace.id, fb.workspaceId))
      .leftJoin(schema.oauthClient, eq(schema.oauthClient.clientId, fb.clientId))
      .leftJoin(schema.machine, eq(schema.machine.id, fb.machineId))
      .orderBy(desc(fb.createdAt))
      .limit(filter.limit);

  let rows;
  try {
    rows = await joined(
      db
        .select({
          ...base,
          status: review.status,
          note: review.note,
          reviewedAt: review.updatedAt,
          senderAddress: feedbackEmail.address,
          senderName: feedbackEmail.name,
        })
        .from(fb)
        .leftJoin(review, eq(review.feedbackId, fb.id))
        .leftJoin(feedbackEmail, eq(feedbackEmail.feedbackId, fb.id))
        .where(
          and(
            ...conditions,
            // Open feedback has no review row (setFeedbackStatus deletes it).
            filter.status &&
              (filter.status === "open" ? isNull(review.status) : eq(review.status, filter.status)),
          ),
        )
        .$dynamic(),
    );
  } catch (error) {
    // Until the feedback_review and feedback_email migrations have run, everything is open.
    if (!isMissingTable(error)) throw error;
    if (filter.status && filter.status !== "open") return { feedback: [] };
    const open = await joined(
      db
        .select(base)
        .from(fb)
        .where(and(...conditions))
        .$dynamic(),
    );
    rows = open.map((row) => ({
      ...row,
      status: null,
      note: null,
      reviewedAt: null,
      senderAddress: null,
      senderName: null,
    }));
  }
  const github = await githubUsers(
    db,
    rows.flatMap((row) => (row.userId ? [row.userId] : [])),
    githubToken,
  );
  return {
    feedback: rows.map((row) => ({
      id: row.id,
      at: row.createdAt.toISOString(),
      source: row.source,
      category: row.category,
      summary: row.summary,
      details: cut(row.details),
      tool: row.tool,
      page: row.page,
      agent: row.agent,
      machine: row.machine,
      user: row.userId
        ? {
            id: row.userId,
            email: row.email,
            name: row.name,
            github: github.get(row.userId) ?? null,
          }
        : null,
      // Who an email says it's from. Anyone can write any address, so it isn't matched to a user.
      sender: row.senderAddress ? { email: row.senderAddress, name: row.senderName } : null,
      workspace: row.workspaceId ? { id: row.workspaceId, name: row.workspaceName } : null,
      status: row.status ?? "open",
      note: row.note,
      reviewedAt: iso(row.reviewedAt),
    })),
  };
}

function cut(details: string | null) {
  if (!details) return null;
  return details.length > DETAILS_CHARS ? `${details.slice(0, DETAILS_CHARS - 1)}…` : details;
}

/** The feedback with these ids that exists, each with its summary and current status. */
export async function feedbackStatuses(db: Db, ids: string[]) {
  const { feedback: fb, feedbackReview: review } = schema;
  const rows = await db
    .select({ id: fb.id, summary: fb.summary, status: review.status, note: review.note })
    .from(fb)
    .leftJoin(review, eq(review.feedbackId, fb.id))
    .where(inArray(fb.id, ids));
  return rows.map((row) => ({ ...row, status: row.status ?? "open" }));
}

/**
 * Records where these pieces of feedback stand. Open deletes the record, so open feedback is
 * always feedback without one. Nothing is sent to the people who sent it.
 */
export async function setFeedbackStatus(
  db: Db,
  ids: string[],
  update: { status: FeedbackStatus; note: string | null; operatorId: string },
) {
  if (update.status === "open") {
    await db.delete(schema.feedbackReview).where(inArray(schema.feedbackReview.feedbackId, ids));
    return;
  }
  const values = { ...update, updatedAt: new Date() };
  await db
    .insert(schema.feedbackReview)
    .values(ids.map((feedbackId) => ({ feedbackId, ...values })))
    .onConflictDoUpdate({ target: schema.feedbackReview.feedbackId, set: values });
}
