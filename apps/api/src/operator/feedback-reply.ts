/**
 * An operator's one-off email to the person who sent a piece of feedback (the operator MCP
 * server's email_feedback_sender, an ops action in ops-actions.ts). It's sent from EMAIL_FROM on
 * the sending domain, and replies go to the team's feedback inbox. Nothing else ever writes to a
 * sender: list_feedback and set_feedback_status are for our own records.
 */
import { AppError } from "@relayrunner/errors";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "../db/index.ts";
import { DEFAULT_FROM, sendEmail } from "../email.ts";
import type { Env } from "../env.ts";

const ACTION = "email_feedback_sender";

export const FeedbackReplyArgs = z.object({
  id: z.string().min(1).max(100),
  message: z.string().trim().min(1).max(5000),
  subject: z.string().trim().min(1).max(200).optional(),
});
export type FeedbackReplyArgs = z.infer<typeof FeedbackReplyArgs>;

interface Reply {
  to: string;
  replyTo: string;
  subject: string;
  message: string;
  feedback: { summary: string; sentAt: Date };
}

export interface FeedbackReplyPlan {
  reply: Reply;
  preview: string;
}

/** The email this would send, and a preview of it, or an error when it can't be sent. */
export async function planFeedbackReply(
  env: Env,
  db: Db,
  args: FeedbackReplyArgs,
  argsJson: string,
): Promise<FeedbackReplyPlan> {
  const { feedback: fb, user } = schema;
  const [row] = await db
    .select({ summary: fb.summary, at: fb.createdAt, name: user.name, email: user.email })
    .from(fb)
    .leftJoin(user, eq(user.id, fb.userId))
    .where(eq(fb.id, args.id))
    .limit(1);
  if (!row) throw new AppError("NOT_FOUND", { message: `No feedback ${args.id}.` });
  if (!row.email)
    throw new AppError("INVALID_REQUEST", {
      message: "That feedback is an anonymous crash report, so it has no address to write to.",
    });
  const replyTo = env.FEEDBACK_EMAIL || env.OPERATOR_ALERT_EMAIL;
  if (!replyTo)
    throw new AppError("INVALID_REQUEST", {
      message: "There's no team inbox (FEEDBACK_EMAIL) for the reply to come back to.",
    });

  // Earlier emails about this feedback, from the audit log. The same email twice is refused, so a
  // repeated confirm can't send it again.
  const earlier = await db
    .select({ args: schema.opsAudit.args, at: schema.opsAudit.at })
    .from(schema.opsAudit)
    .where(
      and(
        eq(schema.opsAudit.action, ACTION),
        eq(sql`json_extract(${schema.opsAudit.args}, '$.id')`, args.id),
      ),
    )
    .orderBy(desc(schema.opsAudit.at));
  const same = earlier.find((sent) => sent.args === argsJson);
  if (same)
    throw new AppError("INVALID_REQUEST", {
      message: `This exact email was already sent on ${same.at.toISOString()}.`,
    });

  const reply: Reply = {
    to: row.email,
    replyTo,
    subject: args.subject ?? `About your RelayRunner feedback: ${clip(row.summary, 80)}`,
    message: args.message,
    feedback: { summary: row.summary, sentAt: row.at },
  };
  const before = earlier[0]
    ? ` We emailed them about it ${earlier.length === 1 ? "once" : `${earlier.length} times`} before, last on ${earlier[0].at.toISOString()}.`
    : "";
  const preview = [
    `Email ${row.name ? `${row.name} <${row.email}>` : row.email} about their feedback ${args.id} ("${clip(row.summary, 80)}"), from ${env.EMAIL_FROM || DEFAULT_FROM}, with replies going to ${replyTo}.${before}`,
    `Subject: ${reply.subject}`,
    `Message:\n${reply.message}`,
  ].join("\n\n");
  return { reply, preview };
}

/** Sends the planned email, or throws EMAIL_NOT_SENT so the action isn't recorded as applied. */
export async function sendFeedbackReply(env: Env, reply: Reply) {
  const sent = await sendEmail(env, {
    to: reply.to,
    replyTo: reply.replyTo,
    template: "feedback-reply",
    context: { subject: reply.subject, message: reply.message, feedback: reply.feedback },
  });
  if (!sent) throw new AppError("EMAIL_NOT_SENT");
}

function clip(text: string, chars: number) {
  return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}
