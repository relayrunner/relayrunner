import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { removeUser } from "./admin-delete.ts";
import { EMAILS_PER_HOUR, handleFeedbackEmail } from "./email-feedback.ts";
import { feedbackBot } from "./slack-feedback.ts";
import { FEEDBACK_RATE } from "./feedback.ts";
import { listFeedback } from "./feedback-review.ts";
import { handleOperatorPingBatch } from "./operator-pings.ts";

const INBOX = "feedback@example.dev";
let env: Env;

beforeEach(async () => {
  env = {
    ...(await testing.createTestEnv()),
    FEEDBACK_EMAIL: INBOX,
    SLACK_BOT_TOKEN: "xoxb-test",
    FEEDBACK_SLACK_CHANNEL: "C0FEEDBACK",
  };
});

let seq = 0;

/** An email as the group sends it on. */
function email(headers: Record<string, string>, body = "It broke.") {
  const all = {
    From: "Ada <ada@example.com>",
    To: INBOX,
    Subject: "A question",
    "Message-ID": `<m${++seq}@example.com>`,
    "Content-Type": "text/plain; charset=utf-8",
    ...headers,
  };
  const head = Object.entries(all).map(([key, value]) => `${key}: ${value}`);
  return `${head.join("\r\n")}\r\n\r\n${body.replace(/\n/g, "\r\n")}`;
}

const deliver = (raw: string, now?: number) =>
  handleFeedbackEmail({ raw: new Blob([raw]).stream() }, env, now);

const saved = async () =>
  (
    await createDb(env.DB)
      .select()
      .from(schema.feedback)
      .innerJoin(schema.feedbackEmail, eq(schema.feedbackEmail.feedbackId, schema.feedback.id))
  ).map((row) => ({ ...row.feedback, from: row.feedback_email }));

describe("an email to the feedback inbox", () => {
  test("is saved as feedback, once however often it's delivered", async () => {
    const raw = email(
      { "Message-ID": "<one@example.com>" },
      "Hi team,\n\nMy token=hunter22 leaks.",
    );
    expect(await deliver(raw)).toBe("saved");
    expect(await deliver(raw)).toBe("saved");
    expect(await saved()).toEqual([
      expect.objectContaining({
        source: "email",
        category: "other",
        userId: null,
        summary: "A question",
        details: "Hi team,\n\nMy token=[redacted] leaks.",
        from: expect.objectContaining({
          address: "ada@example.com",
          name: "Ada",
          messageId: "one@example.com",
        }),
      }),
    ]);
  });

  test("names the original sender when the group rewrote From", async () => {
    await deliver(
      email({
        From: `"'Sengi Team' via Example Feedback" <${INBOX}>`,
        "X-Original-From": "Sengi Team <Hello@Sengi.example>",
      }),
    );
    await deliver(
      email({
        From: `"'Bo' via Example Feedback" <${INBOX}>`,
        "X-Original-Sender": "bo@example.org",
      }),
    );
    expect((await saved()).map(({ from }) => [from.name, from.address])).toEqual([
      ["Sengi Team", "hello@sengi.example"],
      ["Bo", "bo@example.org"],
    ]);
  });

  test("skips the app's own copies, operators and automatic replies", async () => {
    const op = await testing.signInOperator(env);
    expect(
      await deliver(
        email({
          From: `"'RelayRunner' via Example Feedback" <${INBOX}>`,
          "X-Original-From": "RelayRunner <noreply@send.relayrunner.app>",
          "Reply-To": "someone@example.com",
        }),
      ),
    ).toBe("ours");
    expect(await deliver(email({ From: op.user.email.toUpperCase() }))).toBe("ours");
    expect(await deliver(email({ "Auto-Submitted": "auto-replied" }))).toBe("automatic");
    expect(await deliver(email({ From: INBOX }))).toBe("no_sender");
    expect(await saved()).toEqual([]);
  });

  test("keeps a reply's own words, HTML-only text and attachment names", async () => {
    await deliver(
      email(
        {},
        "Works now, thanks.\n\nOn Tue, Dec 22, 2026 at 9:00 AM Us\n<us@example.dev> wrote:\n> Fixed?\n>\n> Us\n",
      ),
    );
    await deliver(
      email(
        { "Content-Type": "text/html" },
        "<head><title>x</title><style>p{}</style></head><!-- <p>no</p> --><p>Hello <b>there</b> &amp; you</p><p>1 &#60; 2</p>",
      ),
    );
    await deliver(
      email(
        { "Content-Type": 'multipart/mixed; boundary="b"' },
        '--b\nContent-Type: text/plain\n\nSee this.\n--b\nContent-Type: image/png\nContent-Disposition: attachment; filename="shot.png"\n\nabc\n--b--\n',
      ),
    );
    const details = (await saved()).map((row) => row.details);
    expect(details[0]).toBe("Works now, thanks.");
    expect(details[1]).toBe("Hello there & you\n\n1 < 2");
    expect(details[2]).toBe("Attached: shot.png\n\nSee this.");
  });

  test("stops saving past the limits, for one address and for everyone", async () => {
    const now = Date.now();
    for (let i = 0; i < FEEDBACK_RATE.hour; i++)
      expect(await deliver(email({}), now)).toBe("saved");
    expect(await deliver(email({}), now)).toBe("rate_limited");
    for (let i = FEEDBACK_RATE.hour; i < EMAILS_PER_HOUR; i++)
      expect(await deliver(email({ From: `p${i}@example.com` }), now)).toBe("saved");
    expect(await deliver(email({ From: "new@example.com" }), now)).toBe("rate_limited");
    expect(await deliver(email({ From: "new@example.com" }), now + 3_601_000)).toBe("saved");
  });

  test("posts to Slack with a link to the email, and lists its sender", async () => {
    await deliver(email({ "Message-ID": "<a+b@example.com>" }, "Where are\nthe docs?"));
    const [row] = await saved();
    const posts: Record<string, unknown>[] = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, channel: "C0FEEDBACK", ts: "1.2" });
    });
    const ack = vi.fn();
    const batch = {
      messages: [{ body: { kind: "feedback", feedbackId: row!.id }, attempts: 1, ack, retry() {} }],
    };
    expect(feedbackBot(env)).not.toBeNull();
    await handleOperatorPingBatch(batch as never, env, Date.now(), fetcher as never);
    expect(posts[0]!.text).toBe(
      ":speech_balloon: Feedback from *Ada* (ada@example.com) by <https://mail.google.com/mail/#search/rfc822msgid%3Aa%2Bb%40example.com|email>\n> A question\n> Where are\n> the docs?",
    );
    // The message is remembered, so ✅ and 🚫 on it set the status.
    const [message] = await createDb(env.DB).select().from(schema.feedbackSlackMessage);
    expect(message).toMatchObject({ feedbackId: row!.id, ts: "1.2" });

    const filter = { source: "email", operators: false, limit: 10 } as const;
    const list = await listFeedback(env, createDb(env.DB), filter, async () => null);
    expect(list.feedback).toEqual([
      expect.objectContaining({
        id: row!.id,
        status: "open",
        user: null,
        sender: { email: "ada@example.com", name: "Ada" },
      }),
    ]);
  });

  test("goes when the account with its address is deleted", async () => {
    const person = await testing.signIn(env);
    await deliver(email({ From: person.user.email }));
    await deliver(email({}));
    await removeUser(env, createDb(env.DB), person.user.id);
    expect((await saved()).map(({ from }) => from.address)).toEqual(["ada@example.com"]);
  });
});
