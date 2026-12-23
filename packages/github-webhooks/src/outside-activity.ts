// What people outside the team do on RelayRunner's own repos, from the org webhook (docs/github-app.md):
// issues, pull requests, comments and reviews. The API posts each one to Slack.
import { isRecord, type OutsideActivity, stringOrNull, type WebhookMessage } from "./message.ts";

// How GitHub describes the team in author_association. Everyone else is from outside.
const TEAM = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

// The event's own object in the payload, the actions worth telling, and what they mean. A review's
// inline comments come inside the review, so pull_request_review_comment isn't here.
const EVENTS: Record<string, { subject: string; actions: Record<string, OutsideActivity["did"]> }> =
  {
    issues: { subject: "issue", actions: { opened: "opened", reopened: "reopened" } },
    pull_request: {
      subject: "pull_request",
      actions: { opened: "opened", reopened: "reopened" },
    },
    issue_comment: { subject: "comment", actions: { created: "commented" } },
    pull_request_review: { subject: "review", actions: { submitted: "reviewed" } },
  };

// Slack shows a short excerpt, so the queue message needn't carry a long description.
const MAX_BODY = 2000;

/**
 * An org webhook delivery → queue message, or null when it isn't outside activity: another event or
 * action, a bot, or someone on the team. Never throws.
 */
export function toOutsideActivityMessage(
  event: string,
  deliveryId: string,
  payload: unknown,
  receivedAt = new Date().toISOString(),
): WebhookMessage | null {
  if (!isRecord(payload) || !Object.hasOwn(EVENTS, event)) return null;
  const { subject, actions } = EVENTS[event]!;
  const action = stringOrNull(payload.action);
  if (!action || !Object.hasOwn(actions, action)) return null;
  const item = payload[subject];
  const thread = payload.issue ?? payload.pull_request;
  const repo = payload.repository;
  if (
    !isRecord(item) ||
    !isRecord(item.user) ||
    !isRecord(thread) ||
    !isRecord(repo) ||
    typeof item.user.id !== "number" ||
    typeof item.user.login !== "string" ||
    typeof item.html_url !== "string" ||
    typeof thread.number !== "number" ||
    typeof thread.title !== "string" ||
    typeof repo.full_name !== "string"
  )
    return null;
  if (item.user.type !== "User" || TEAM.has(String(item.author_association))) return null;
  // Someone on the team, or a bot, reopening an outsider's issue is not the outsider's doing.
  if (isRecord(payload.sender) && payload.sender.id !== item.user.id) return null;
  return {
    app: "org",
    deliveryId,
    action,
    installationId: null,
    receivedAt,
    event: "outside_activity",
    repository: { id: Number(repo.id), fullName: repo.full_name },
    activity: {
      did: actions[action]!,
      author: { id: item.user.id, login: item.user.login },
      // GitHub sends a pull request's comments as issue comments, marked with `pull_request`.
      on: payload.issue && !isRecord(thread.pull_request) ? "issue" : "pull_request",
      number: thread.number,
      title: thread.title,
      url: item.html_url,
      body: (stringOrNull(item.body) ?? "").slice(0, MAX_BODY),
      reviewState: event === "pull_request_review" ? stringOrNull(item.state) : null,
    },
  };
}
