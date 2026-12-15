import { escapeHtml, renderEmailCard, type RenderedEmail } from "./card.ts";

/**
 * An operator's one-off note to the person who sent a piece of feedback (the operator MCP server's
 * email_feedback_sender, apps/api/src/operator/feedback-reply.ts). The operator writes the message;
 * this only frames it and quotes what the person sent. Replies go to the team inbox.
 */
export function renderFeedbackReplyEmail(ctx: {
  subject: string;
  message: string;
  /** The feedback being answered: its summary and when it was sent. */
  feedback: { summary: string; sentAt: Date };
}): RenderedEmail {
  const sent = ctx.feedback.sentAt.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const quote = `On ${sent} you wrote: "${ctx.feedback.summary}"`;
  return renderEmailCard({
    subject: ctx.subject,
    preheader: ctx.message.slice(0, 120),
    title: "About your feedback",
    bodyHtml: [
      `<div style="white-space:pre-wrap;word-break:break-word;">${escapeHtml(ctx.message)}</div>`,
      "<br>",
      `<div style="white-space:pre-wrap;word-break:break-word;font-style:italic;">${escapeHtml(quote)}</div>`,
    ].join(""),
    text: [ctx.message, "", quote, "", "Reply to this email to reach the RelayRunner team."].join(
      "\n",
    ),
    footNoteHtml: "Reply to this email to reach the RelayRunner team.",
  });
}
