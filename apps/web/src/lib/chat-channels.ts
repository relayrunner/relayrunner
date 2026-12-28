import type { ChatAlert, ChatKind } from "@relayrunner/email/catalog";
import { api } from "@/lib/api";

/** A chat the workspace posts its alerts to (GET /api/chat-channels). Its secret never comes back. */
export type ChatChannel = {
  id: string;
  kind: ChatKind;
  /** The Telegram chat, or the webhook URL's last four characters. */
  hint: string;
  alerts: ChatAlert[];
  lastSentAt: string | null;
  /** Why the last message didn't arrive. */
  error: string | null;
  /** When it stopped posting, after failing for days. A test that arrives starts it again. */
  pausedAt: string | null;
};

export type ChatTarget =
  | { kind: "telegram"; token: string; chat: string }
  | { kind: "slack" | "discord"; url: string };

export function listChatChannels() {
  return api<{ channels: ChatChannel[] }>("/chat-channels");
}

/** Posts to the chat first, and saves it only when that arrives. */
export function addChatChannel(target: ChatTarget, alerts: ChatAlert[]) {
  return api<ChatChannel>("/chat-channels", {
    method: "POST",
    body: JSON.stringify({ target, alerts }),
  });
}

export function setChatAlerts(id: string, alerts: ChatAlert[]) {
  return api<ChatChannel>(`/chat-channels/${id}`, {
    method: "PUT",
    body: JSON.stringify({ alerts }),
  });
}

export function testChatChannel(id: string) {
  return api<{ sent: { ok: true } | { ok: false; error: string }; channel: ChatChannel }>(
    `/chat-channels/${id}/test`,
    { method: "POST", body: "{}" },
  );
}

export function removeChatChannel(id: string) {
  return api<{ removed: true }>(`/chat-channels/${id}`, { method: "DELETE" });
}
