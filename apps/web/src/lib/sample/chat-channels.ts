import type { ChatChannel } from "../chat-channels.ts";

/** Previews without an API: posting to a Telegram group. */
export const sampleChatChannels = (): ChatChannel[] => [
  {
    id: "sample-telegram",
    kind: "telegram",
    hint: "-1001234567890",
    alerts: ["long-wait", "runner-offline", "runner-problem", "routing-problem"],
    lastSentAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    error: null,
    pausedAt: null,
  },
];
