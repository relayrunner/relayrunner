/**
 * Emails to the feedback inbox (FEEDBACK_EMAIL, a Google Group) as feedback, stored and announced
 * like the rest. The group sends each email on to an address that Cloudflare Email Routing hands to
 * this Worker's `email` handler (index.ts). Setup: apps/ops/README.md.
 *
 * Nothing here checks that an email is from who it says, so its sender is stored as written
 * (feedback_email) and never matched to a user. Our own emails and operators' are skipped: the
 * app already saved what it emails to the inbox.
 */
import { and, eq, gt, sql } from "drizzle-orm";
import PostalMime, { addressParser, type Address, type Email } from "postal-mime";
import { createDb, type Db, schema } from "../db/index.ts";
import { DEFAULT_FROM } from "../email.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { cleanText, FEEDBACK_RATE, sanitizeFeedback } from "./feedback.ts";
import { htmlText } from "./html-text.ts";
import { announceFeedback } from "./new-feedback.ts";

// The words come before the attachments, so the start of a big email is enough.
const MAX_BYTES = 2 * 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
/** Emails saved per hour from everyone together, so a flood of made-up senders can't fill Slack. */
export const EMAILS_PER_HOUR = 60;

type Sender = { address: string; name: string | null };

/** What an email did, for logs and tests. */
export type EmailOutcome = "saved" | "ours" | "automatic" | "no_sender" | "empty" | "rate_limited";

/** Saves an email to the feedback inbox as feedback, or skips it. Throws when it should be resent. */
export async function handleFeedbackEmail(
  message: Pick<ForwardableEmailMessage, "raw">,
  env: Env,
  now = Date.now(),
): Promise<EmailOutcome> {
  const email = await PostalMime.parse(await readStart(message.raw, MAX_BYTES));
  const outcome = await saveEmail(env, createDb(env.DB), email, now);
  if (outcome !== "saved")
    log.info("feedback.email_skipped", "email not saved as feedback", { reason: outcome });
  return outcome;
}

async function saveEmail(env: Env, db: Db, email: Email, now: number): Promise<EmailOutcome> {
  const sender = originalSender(email, env.FEEDBACK_EMAIL);
  if (!sender) return "no_sender";
  if (await isOurs(env, db, sender.address)) return "ours";
  // Out-of-office replies and bounces (RFC 3834).
  const auto = header(email, "auto-submitted");
  if (auto && !/^no\b/i.test(auto)) return "automatic";

  const body = withoutQuote(email.text ?? htmlText(email.html ?? ""));
  const names = email.attachments.flatMap((file) =>
    file.filename && !file.related ? [file.filename] : [],
  );
  const { redacted: _, ...entry } = sanitizeFeedback({
    category: "other",
    summary: email.subject?.trim() || body.trim().split("\n", 1)[0]!,
    details: [names.length && `Attached: ${names.join(", ")}`, body].filter(Boolean).join("\n\n"),
  });
  if (!entry.summary) return "empty";

  const messageId = email.messageId?.replace(/^<|>$/g, "").slice(0, 500) || null;
  // The same email delivered again gets the same id.
  const id = messageId ? await emailFeedbackId(sender.address, messageId) : crypto.randomUUID();
  const { feedback, feedbackEmail } = schema;
  const [known] = await db.select({ id: feedback.id }).from(feedback).where(eq(feedback.id, id));
  if (!known) {
    if (await tooMany(db, sender.address, now)) return "rate_limited";
    await db.batch([
      db
        .insert(feedback)
        .values({ id, source: "email", createdAt: new Date(now), ...entry })
        .onConflictDoNothing(),
      db
        .insert(feedbackEmail)
        .values({ feedbackId: id, ...sender, messageId })
        .onConflictDoNothing(),
    ]);
  }
  // A delivery that saved the email but couldn't queue it fails, and the resent one queues it.
  if (!(await announceFeedback(env, db, id))) throw new Error("feedback email not announced");
  return "saved";
}

/** At most the first `max` bytes of a stream. */
async function readStart(stream: ReadableStream<Uint8Array>, max: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk.subarray(0, max - size));
    size += chunk.byteLength;
    if (size >= max) break;
  }
  return new Blob(chunks as Uint8Array<ArrayBuffer>[]);
}

function header(email: Email, key: string) {
  return email.headers.find((line) => line.key === key)?.value.trim();
}

/**
 * Who wrote the email. For senders whose domain forbids sending on (DMARC), the group puts its own
 * address in From, as "'Ada' via Feedback", and theirs in X-Original-From and X-Original-Sender.
 */
function originalSender(email: Email, inbox: string | undefined): Sender | null {
  const parsed = (key: string) => addressParser(header(email, key) ?? "", { flatten: true })[0];
  const group = inbox?.toLowerCase();
  const candidates: (Address | undefined)[] = [
    parsed("x-original-from"),
    email.from,
    parsed("x-original-sender"),
    email.replyTo?.[0],
  ];
  for (const candidate of candidates) {
    const address = candidate?.address?.trim().toLowerCase();
    if (!candidate || !address?.includes("@") || address === group) continue;
    const name = candidate.name || viaName(email.from?.name ?? "");
    return { address: cleanText(address, 320, true), name: cleanText(name, 100, true) || null };
  }
  return null;
}

/** The name in the From a group rewrote: Ada, for "'Ada' via Feedback". */
function viaName(from: string) {
  return /^'(.+)' via /.exec(from)?.[1] ?? "";
}

/** Whether we sent it: from the domain the app sends from, or from an operator. */
async function isOurs(env: Env, db: Db, address: string) {
  const ours = (env.EMAIL_FROM || DEFAULT_FROM).toLowerCase().split("@")[1]!.replace(/>$/, "");
  const domain = address.split("@").at(-1)!;
  if (domain === ours || domain.endsWith(`.${ours}`)) return true;
  const operators = await db
    .select({ email: schema.user.email })
    .from(schema.user)
    .where(eq(schema.user.role, "operator"));
  return operators.some((operator) => operator.email.toLowerCase() === address);
}

async function tooMany(db: Db, address: string, now: number) {
  const { feedback, feedbackEmail } = schema;
  const recent = sql`${feedback.createdAt} > ${now - HOUR_MS}`;
  const theirs = sql`${feedbackEmail.address} = ${address}`;
  const [count] = await db
    .select({
      hour: sql<number>`coalesce(sum(case when ${recent} then 1 else 0 end), 0)`,
      theirHour: sql<number>`coalesce(sum(case when ${recent} and ${theirs} then 1 else 0 end), 0)`,
      theirDay: sql<number>`coalesce(sum(case when ${theirs} then 1 else 0 end), 0)`,
    })
    .from(feedback)
    .innerJoin(feedbackEmail, eq(feedbackEmail.feedbackId, feedback.id))
    .where(and(gt(feedback.createdAt, new Date(now - 24 * HOUR_MS)), eq(feedback.source, "email")));
  return (
    count!.hour >= EMAILS_PER_HOUR ||
    count!.theirHour >= FEEDBACK_RATE.hour ||
    count!.theirDay >= FEEDBACK_RATE.day
  );
}

/** A reply without the earlier emails quoted under it, or the whole text when that's all there is. */
function withoutQuote(text: string) {
  const lines = text.replace(/\r\n?/g, "\n").trimEnd().split("\n");
  let end = lines.length;
  while (end > 0 && /^\s*(>|$)/.test(lines[end - 1]!)) end--;
  if (end === lines.length) return text;
  // "On Tuesday, Ada <ada@example.com> wrote:", which mail apps wrap over two lines.
  if (/wrote:\s*$/.test(lines[end - 1] ?? "")) {
    end--;
    if (!/^On\b/.test(lines[end]!) && /^On\b/.test(lines[end - 1] ?? "")) end--;
  }
  return lines.slice(0, end).join("\n").trim() || text;
}

/** An id for an email that's the same each time it's delivered. */
async function emailFeedbackId(address: string, messageId: string) {
  const bytes = new TextEncoder().encode(`${address}\n${messageId}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(hash.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0"));
  return `email-${hex.join("")}`;
}
