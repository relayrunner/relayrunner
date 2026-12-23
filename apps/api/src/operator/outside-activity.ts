/**
 * Pings for what people outside the team do on RelayRunner's own GitHub repos: issues, pull
 * requests, comments and reviews. The org's webhook posts to the webhooks Worker, which leaves out
 * the team and bots (packages/github-webhooks/src/outside-activity.ts), and the operator-pings queue
 * posts the rest to #relayrunner-github as the RelayRunner Ops Slack bot. Setup: docs/github-app.md.
 */
import type { OutsideActivity } from "@relayrunner/github-webhooks";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { clip } from "./feedback.ts";
import { esc, githubLink, slackLink } from "./notify.ts";
import { slackApi } from "./slack-feedback.ts";

const EXCERPT_CHARS = 400;

/**
 * Posts as the bot in GITHUB_SLACK_CHANNEL, or through `fallback` (the ops Slack) when that isn't
 * set up or the post fails, such as when the bot isn't in the channel. Null with neither.
 */
export function outsideActivityPost(
  env: Pick<Env, "SLACK_BOT_TOKEN" | "GITHUB_SLACK_CHANNEL">,
  fallback: ((text: string) => Promise<unknown>) | null,
  fetcher: typeof fetch = fetch,
) {
  const { SLACK_BOT_TOKEN: token, GITHUB_SLACK_CHANNEL: channel } = env;
  if (!token || !channel) return fallback;
  return async (text: string) => {
    try {
      const message = { channel, text, unfurl_links: false, unfurl_media: false };
      await slackApi(token, "chat.postMessage", message, fetcher);
    } catch (error) {
      if (!fallback) throw error;
      log.error("operator.outside_activity_fell_back", "outside activity sent to the ops Slack", {
        error,
      });
      await fallback(text);
    }
  };
}

/** The Slack text for one, or null when it's an operator's, whose org membership GitHub didn't show. */
export async function outsideActivityText(db: Db, repo: string, activity: OutsideActivity) {
  const { author, on, number, title, url } = activity;
  const [operator] = await db
    .select({ id: schema.user.id })
    .from(schema.account)
    .innerJoin(schema.user, eq(schema.user.id, schema.account.userId))
    .where(
      and(
        eq(schema.account.providerId, "github"),
        eq(schema.account.accountId, String(author.id)),
        eq(schema.user.role, "operator"),
      ),
    )
    .limit(1);
  if (operator) return null;
  const thing = on === "issue" ? "issue" : "PR";
  const { icon, verb } = wording(activity);
  const lead = `${icon} *${githubLink(author.login, author.login)}* ${verb} ${thing} ${slackLink(url, `${repo}#${number}`)}: ${esc(clip(title, 200))}`;
  const excerpt = clip(plain(activity.body), EXCERPT_CHARS);
  return excerpt ? `${lead}\n${esc(excerpt).replace(/^/gm, "> ")}` : lead;
}

function wording({ did, on, reviewState }: OutsideActivity) {
  if (did === "commented") return { icon: ":speech_balloon:", verb: "commented on" };
  if (did === "reviewed") {
    if (reviewState === "approved") return { icon: ":mag:", verb: "approved" };
    if (reviewState === "changes_requested") return { icon: ":mag:", verb: "requested changes on" };
    return { icon: ":mag:", verb: "reviewed" };
  }
  return { icon: on === "issue" ? ":memo:" : ":twisted_rightwards_arrows:", verb: did };
}

/** Markdown without its HTML comments (issue and PR templates are full of them) or blank lines. */
const plain = (markdown: string) =>
  markdown
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
