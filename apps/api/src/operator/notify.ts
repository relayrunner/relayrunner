/**
 * Where operator notices go. Every notice for RelayRunner's own operators, problems and news alike,
 * takes its destinations from OPERATOR_ROUTES: the ops Slack (OPERATOR_SLACK_WEBHOOK_URL, or
 * FEEDBACK_SLACK_WEBHOOK_URL for feedback when that's set), the operator inbox (OPERATOR_ALERT_EMAIL, or FEEDBACK_EMAIL for feedback, plus each operator who
 * turned the type on in Account settings), or both. To move a kind, change its line there.
 *
 * Alerts to a workspace's own people (src/alerts) and the event webhooks operators subscribe to
 * through the ops MCP server (event-webhooks.ts) aren't operator notices and don't come through here.
 */
import { createDb } from "../db/index.ts";
import { type OperatorEmail, sendEmail, type EmailArgs } from "../email.ts";
import type { Env } from "../env.ts";
import type { DistributiveOmit } from "../machines/machines.ts";
import { operatorRecipients } from "../notifications.ts";
import { log } from "../log.ts";

type Route = { slack: boolean; email: boolean };

export const OPERATOR_ROUTES = {
  // Problems: something of ours needs an operator, so they go to both.
  "health-alert": { slack: true, email: true }, // failing crons, tasks, provider syncs, relays, and their recoveries; email only for ours (health-issues.ts)
  "dead-letter-alert": { slack: true, email: true }, // webhook dead letters rising
  "d1-overload": { slack: true, email: false }, // D1 turned queries away; most of the work retries itself
  "price-check": { slack: true, email: true }, // new prices, or a price page that stopped reading or reads again
  feedback: { slack: true, email: true }, // from the dashboard, agents and machines
  grant: { slack: true, email: false }, // an operator granted balance credit, so the others see each one
  funding: { slack: true, email: false }, // a top-up was paid, refunded or disputed, or a workspace subscribed to or canceled a plan
  // News: nothing to do. Emailing one needs an email template for it first.
  milestone: { slack: true, email: false }, // signups, installs, firsts, Mac app, evaluations, uninstalls
  unroutable: { slack: true, email: false }, // runs that couldn't be routed
  "usage-limit": { slack: true, email: false }, // a workspace passed its relay limit
  outsized: { slack: true, email: false }, // a workspace routed a large share of all jobs
  "long-waits": { slack: true, email: false }, // many of a workspace's routed jobs waited over 15 minutes
  digest: { slack: true, email: false }, // the daily and weekly digests
} as const satisfies Record<string, Route> & Record<OperatorEmail["template"], Route>;

export type OperatorNotice = keyof typeof OPERATOR_ROUTES;

/** Escapes text for Slack's mrkdwn, so a name can't add formatting or links. */
export function esc(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A Slack mrkdwn link, with `|` and `>` in the URL encoded so they can't end it early. */
export function slackLink(url: string, text: string) {
  return `<${url.replace(/[|>]/g, encodeURIComponent)}|${esc(text)}>`;
}

/** A Slack mrkdwn link on GitHub, for a path such as `owner/repo/actions/runs/1`. */
export function githubLink(path: string, text: string) {
  return slackLink(`https://github.com/${encodeURI(path)}`, text);
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
/** A count for a Slack message, such as 3K. */
export const compactCount = (n: number) => compact.format(n);

/** The first `max` items joined by commas, then "and N more". */
export function listed(items: string[], max: number) {
  const more = items.length - max;
  return items.slice(0, max).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** A workspace's page in the operator admin. */
export const adminWorkspaceUrl = (dashboard: string, workspaceId: string) =>
  `${dashboard}/admin/workspaces/${encodeURIComponent(workspaceId)}`;

/**
 * A workspace's name in bold for Slack, linked to its admin page when the dashboard's address is
 * given, so an operator can open the account a notice is about.
 */
export function workspaceLink(workspace: { id: string; name: string }, dashboard?: string) {
  const name = dashboard
    ? slackLink(adminWorkspaceUrl(dashboard, workspace.id), workspace.name)
    : esc(workspace.name);
  return `*${name}*`;
}

/** Posts `text` to a Slack (`text`) or Discord (`content`) incoming webhook. Throws on a non-2xx. */
export async function postToWebhook(url: string, text: string, fetcher: typeof fetch = fetch) {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, content: text }),
  });
  if (!response.ok) throw new Error(`webhook answered ${response.status}`);
}

/**
 * The Slack webhook for a kind, or null when that kind doesn't go to Slack or none is set. Feedback
 * goes to its own channel (FEEDBACK_SLACK_WEBHOOK_URL) when that's set, else to the ops Slack.
 */
export function opsSlack(
  env: Pick<Env, "OPERATOR_SLACK_WEBHOOK_URL" | "FEEDBACK_SLACK_WEBHOOK_URL">,
  kind: OperatorNotice,
) {
  if (!OPERATOR_ROUTES[kind].slack) return null;
  return (
    (kind === "feedback" && env.FEEDBACK_SLACK_WEBHOOK_URL) ||
    env.OPERATOR_SLACK_WEBHOOK_URL ||
    null
  );
}

/**
 * Emails operator alerts, each of a kind that goes to email, to the team inbox (FEEDBACK_EMAIL for
 * feedback, else OPERATOR_ALERT_EMAIL) and to each operator who asked for their own copy. Reads
 * who that is once per kind. Never throws.
 */
export async function emailOperators(env: Env, ...emails: DistributiveOmit<OperatorEmail, "to">[]) {
  const due = emails.filter((args) => OPERATOR_ROUTES[args.template].email);
  if (!due.length) return;
  if (!env.EMAIL) {
    log.warn("email.no_binding", "email not sent: no EMAIL binding", {
      template: due[0]!.template,
    });
    return;
  }
  const recipients = new Map<OperatorEmail["template"], Promise<Set<string>>>();
  const recipientsOf = (template: OperatorEmail["template"]) => {
    let found = recipients.get(template);
    if (!found) recipients.set(template, (found = readRecipients(env, template)));
    return found;
  };
  await Promise.all(
    due.map(async (args) => {
      const to = await recipientsOf(args.template);
      await Promise.all([...to].map((to) => sendEmail(env, { ...args, to } as EmailArgs)));
    }),
  );
}

async function readRecipients(env: Env, template: OperatorEmail["template"]) {
  const inbox = template === "feedback" ? env.FEEDBACK_EMAIL : env.OPERATOR_ALERT_EMAIL;
  const recipients = new Set(inbox ? [inbox] : []);
  try {
    for (const to of await operatorRecipients(createDb(env.DB), template)) recipients.add(to);
  } catch (error) {
    log.error("email.operators_not_read", "operators not read", { template, error });
  }
  return recipients;
}

/**
 * Sends a notice of one kind everywhere that kind goes: `slack` as the Slack message, each of
 * `emails` as an email. No emails keeps it to Slack, for a notice nobody has to act on. Never
 * throws; a failed post is logged and the emails still go.
 */
export async function notifyOperators(
  env: Env,
  notice: {
    kind: OperatorEmail["template"];
    slack: string;
    emails: DistributiveOmit<OperatorEmail, "to">[];
  },
  fetcher: typeof fetch = fetch,
) {
  const { kind } = notice;
  const url = opsSlack(env, kind);
  await Promise.all([
    url &&
      postToWebhook(url, notice.slack, fetcher).catch((error) =>
        log.error("operator.notice_not_posted", "operator notice not posted", {
          kind,
          error,
        }),
      ),
    emailOperators(env, ...notice.emails),
  ]);
}
