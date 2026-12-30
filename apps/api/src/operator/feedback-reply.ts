/**
 * An operator's one-off email to the person who sent a piece of feedback (the operator MCP
 * server's email_feedback_sender, an ops action in ops-actions.ts). It's sent from EMAIL_FROM on
 * the sending domain, and replies go to the team's feedback inbox unless the operator names
 * another address. Nothing else ever writes to a
 * sender: list_feedback and set_feedback_status are for our own records.
 */
import { AppError } from "@relayrunner/errors";
import { and, count, eq, max, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "../db/index.ts";
import { DEFAULT_FROM, sendEmail, type EmailArgs } from "../email.ts";
import type { Env } from "../env.ts";
import { clip } from "./feedback.ts";

export const FeedbackReplyArgs = z.object({
  id: z.string().min(1).max(100),
  message: z.string().trim().min(1).max(5000),
  subject: z.string().trim().min(1).max(200).optional(),
  /** Where replies go instead of the team inbox, such as an operator's own address. */
  replyTo: z.email().max(200).optional(),
});
type FeedbackReplyArgs = z.infer<typeof FeedbackReplyArgs>;

type FeedbackReply = Extract<EmailArgs, { template: "feedback-reply" }>;

/** The email this would send, and a preview showing all of it, or why it can't be sent. */
export async function planFeedbackReply(
  env: Env,
  db: Db,
  args: FeedbackReplyArgs,
): Promise<{ summary: string; plan: FeedbackReply }> {
  const replyTo = args.replyTo ?? (env.FEEDBACK_EMAIL || env.OPERATOR_ALERT_EMAIL);
  if (!replyTo)
    throw new AppError("INVALID_REQUEST", {
      message: "There's no team inbox (FEEDBACK_EMAIL) for replies. Pass reply_to instead.",
    });
  const { feedback: fb, feedbackEmail, user, opsAudit: audit } = schema;
  const [[row], [before]] = await Promise.all([
    db
      .select({
        summary: fb.summary,
        at: fb.createdAt,
        name: sql<string | null>`coalesce(${user.name}, ${feedbackEmail.name})`,
        email: sql<string | null>`coalesce(${user.email}, ${feedbackEmail.address})`,
      })
      .from(fb)
      .leftJoin(user, eq(user.id, fb.userId))
      .leftJoin(feedbackEmail, eq(feedbackEmail.feedbackId, fb.id))
      .where(eq(fb.id, args.id))
      .limit(1),
    // Earlier emails about this feedback, from the audit log.
    db
      .select({ times: count(), last: max(audit.at) })
      .from(audit)
      .where(
        and(
          eq(audit.action, "email_feedback_sender"),
          ne(audit.status, "failed"),
          eq(sql`json_extract(${audit.args}, '$.id')`, args.id),
        ),
      ),
  ]);
  if (!row) throw new AppError("NOT_FOUND", { message: `No feedback ${args.id}.` });
  if (!row.email)
    throw new AppError("INVALID_REQUEST", {
      message: "That feedback is an anonymous crash report, so it has no address to write to.",
    });

  const summary = clip(row.summary, 80);
  const plan: FeedbackReply = {
    to: row.email,
    replyTo,
    template: "feedback-reply",
    context: {
      subject: args.subject ?? `About your RelayRunner feedback: ${summary}`,
      message: args.message,
      feedback: { summary: row.summary, sentAt: row.at },
    },
  };
  const times = before?.times ?? 0;
  const earlier =
    times && before?.last
      ? ` We emailed them about it ${times === 1 ? "once" : `${times} times`} before, last on ${before.last.toISOString()}.`
      : "";
  return {
    summary: [
      `Email ${row.name ? `${row.name} <${row.email}>` : row.email} about their feedback ${args.id} ("${summary}"), from ${env.EMAIL_FROM || DEFAULT_FROM}, with replies going to ${replyTo}.${earlier}`,
      `Subject: ${plan.context.subject}`,
      `Message:\n${args.message}`,
    ].join("\n\n"),
    plan,
  };
}

/** Sends the planned email, or throws EMAIL_NOT_SENT so the action is recorded as failed and can be tried again. */
export async function sendFeedbackReply(env: Env, email: FeedbackReply) {
  if (!(await sendEmail(env, email))) throw new AppError("EMAIL_NOT_SENT");
}
