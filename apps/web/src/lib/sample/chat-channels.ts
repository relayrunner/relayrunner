import type { ChatChannel } from "../chat-channels.ts";

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

/** Previews without an API: posting to a Telegram group and a Slack channel, with Discord paused. */
export const sampleChatChannels = (): ChatChannel[] => [
  {
    id: "sample-telegram",
    kind: "telegram",
    hint: "Acme deploys",
    alerts: ["long-wait", "runner-offline"],
    lastSentAt: ago(2),
    error: null,
    pausedAt: null,
  },
  {
    id: "sample-slack",
    kind: "slack",
    hint: "x7Qd",
    alerts: [
      "long-wait",
      "runner-offline",
      "runner-problem",
      "routing-problem",
      "integration-problem",
    ],
    lastSentAt: ago(20),
    error: null,
    pausedAt: null,
  },
  {
    id: "sample-discord",
    kind: "discord",
    hint: "k2Lm",
    alerts: ["routing-problem"],
    lastSentAt: ago(98),
    error: null,
    pausedAt: ago(5),
  },
];
