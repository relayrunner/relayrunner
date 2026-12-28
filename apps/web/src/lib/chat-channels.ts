import type { ChatAlert, ChatKind } from "@relayrunner/email/catalog";
import { api } from "@/lib/api";

/** A chat the workspace posts its alerts to (GET /api/chat-channels). Its secret never comes back. */
export type ChatChannel = {
  id: string;
  kind: ChatKind;
  /** The Telegram chat's name (or its ID), or the webhook URL's last four characters. */
  hint: string;
  alerts: ChatAlert[];
  lastSentAt: string | null;
  /** Why the last message didn't arrive. */
  error: string | null;
  /** When it stopped posting: paused here, or failing for days. A test that arrives starts it again. */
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

/** A chat a Telegram bot heard from in the last day. */
export type TelegramChat = {
  id: string;
  name: string;
  type: "private" | "group" | "supergroup" | "channel";
};

/** A bot and its chats, the latest heard from first. Null when another program reads its messages. */
export type TelegramBot = { bot: string; chats: TelegramChat[] | null };

export function findTelegramChats(token: string) {
  return api<TelegramBot>("/chat-channels/telegram-chats", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export function setChatAlerts(id: string, alerts: ChatAlert[]) {
  return api<ChatChannel>(`/chat-channels/${id}`, {
    method: "PUT",
    body: JSON.stringify({ alerts }),
  });
}

export function pauseChatChannel(id: string) {
  return api<ChatChannel>(`/chat-channels/${id}/pause`, { method: "POST", body: "{}" });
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
