/**
 * Every email a person can turn on or off, in the order Account settings lists them. The API reads
 * `operator`, `on` and `workspace`; the dashboard and the MCP server show `label` and `description`.
 *
 * - `operator`: an operator alert, offered only to operators.
 * - `on`: the default, until the person changes it.
 * - `workspace`: about one workspace, so it can also be turned on or off per workspace.
 *
 * Emails left out always send: the welcome email (sent once, before anyone could choose), a
 * machine taken over (it's how you learn someone else has your machine's token) and an operator's
 * one-off reply to feedback the person sent.
 */
export const NOTIFICATION_TYPES = {
  // To the person who approved the machine in the CLI.
  "machine-connected": {
    operator: false,
    on: true,
    workspace: false,
    label: "Machine connected",
    description: "When you connect a new machine with the CLI.",
  },
  // To a workspace's owners and admins when something in it needs them (apps/api/src/alerts).
  // Each alert goes out once, then at most twice more over the next week while it lasts.
  "integration-problem": {
    operator: false,
    on: true,
    workspace: true,
    label: "Integration problems",
    description:
      "When the GitHub App or a provider connection stops working in a workspace you own or admin.",
  },
  "runner-offline": {
    operator: false,
    on: true,
    workspace: true,
    label: "Offline runners",
    description: "When a shared runner that isn't a laptop stays offline for 15 minutes.",
  },
  "runner-problem": {
    operator: false,
    on: true,
    workspace: true,
    label: "Runner problems",
    description:
      "When a shared runner is low on disk or was removed on GitHub, or a runner keeps failing jobs in setup.",
  },
  "routing-problem": {
    operator: false,
    on: true,
    workspace: true,
    label: "Jobs that can't be routed",
    description:
      "When 3 or more jobs in an hour find no runner in your order they can use, or your workspace passes its relay limit.",
  },
  "long-wait": {
    operator: false,
    on: true,
    workspace: true,
    label: "Long job waits",
    description:
      "When 3 or more routed jobs have each waited over 30 minutes for a runner, one has waited over 2 hours, or a provider stops starting your jobs.",
  },
  // To a workspace's owners and admins on Mondays (apps/api/src/reports/weekly-digest.ts).
  "weekly-digest": {
    operator: false,
    on: true,
    workspace: true,
    label: "Weekly CI digest",
    description:
      "On Mondays, last week's CI minutes, spend and what changed, for each workspace you own or admin.",
  },
  // Operator alerts always go to the team inbox (FEEDBACK_EMAIL, OPERATOR_ALERT_EMAIL). An
  // operator can also get a copy at their own address; off by default, since the team inbox
  // forwards to operators already.
  feedback: {
    operator: true,
    on: false,
    workspace: false,
    label: "Feedback",
    description: "When someone sends feedback from the dashboard or an agent.",
  },
  "dead-letter-alert": {
    operator: true,
    on: false,
    workspace: false,
    label: "Webhook failures",
    description: "When GitHub webhooks keep failing to process.",
  },
  "health-alert": {
    operator: true,
    on: false,
    workspace: false,
    label: "Failing tasks",
    description:
      "When our own background work keeps failing or relay jobs are stuck, and when it works again.",
  },
  "price-check": {
    operator: true,
    on: false,
    workspace: false,
    label: "Price changes",
    description:
      "When the daily price check finds a new price, can't read a page, or reads it again.",
  },
} as const satisfies Record<
  string,
  { operator: boolean; on: boolean; workspace: boolean; label: string; description: string }
>;

export type NotificationType = keyof typeof NOTIFICATION_TYPES;

export function isNotificationType(type: string): type is NotificationType {
  return Object.hasOwn(NOTIFICATION_TYPES, type);
}

/** The chats a workspace can post its alerts to. */
export const CHAT_KINDS = ["telegram", "slack", "discord"] as const;
export type ChatKind = (typeof CHAT_KINDS)[number];
export const CHAT_NAMES: Record<ChatKind, string> = {
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
};

/**
 * What a workspace can post to a chat, in the order the dashboard lists it: the alerts and the weekly
 * digest its owners and admins get by email, and failed jobs, which only go to chats.
 */
export const CHAT_ALERTS = {
  "long-wait": NOTIFICATION_TYPES["long-wait"],
  "runner-offline": NOTIFICATION_TYPES["runner-offline"],
  "runner-problem": NOTIFICATION_TYPES["runner-problem"],
  "routing-problem": NOTIFICATION_TYPES["routing-problem"],
  "integration-problem": {
    label: "Integration problems",
    description: "When the GitHub App, a provider connection or another chat stops working.",
  },
  "weekly-digest": {
    label: NOTIFICATION_TYPES["weekly-digest"].label,
    description: "On Mondays, last week's CI minutes, spend and what changed.",
  },
  "failed-jobs": {
    label: "Failed jobs",
    description: "Jobs that fail on a repo's default branch, about a minute after their run ends.",
  },
} as const satisfies Partial<
  Record<NotificationType | "failed-jobs", { label: string; description: string }>
>;
export type ChatAlert = keyof typeof CHAT_ALERTS;
export const CHAT_ALERT_IDS = Object.keys(CHAT_ALERTS) as [ChatAlert, ...ChatAlert[]];
// Failed jobs can be many, so a chat only gets them once someone asks.
export const DEFAULT_CHAT_ALERTS = CHAT_ALERT_IDS.filter((id) => id !== "failed-jobs");
