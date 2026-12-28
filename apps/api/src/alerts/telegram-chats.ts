/**
 * The chats a Telegram bot heard from lately, so nobody has to look up a chat's ID. Telegram has no
 * list of a bot's chats: it only hands over the messages and invitations of the last day that nothing
 * has read yet. They're read without confirming them or changing which kinds the bot gets, so another
 * program that uses the bot still sees them, though Telegram can cut short its wait for new ones.
 */
import { AppError } from "@relayrunner/errors";
import { z } from "zod";
import {
  BAD_TOKEN,
  BOT_TOKEN,
  refusal,
  TelegramChatAnswer,
  telegramChatName,
  TIMEOUT_MS,
} from "./chat-send.ts";

export type TelegramChat = {
  id: string;
  name: string;
  type: "private" | "group" | "supergroup" | "channel";
};

const Chat = TelegramChatAnswer.extend({
  type: z.enum(["private", "group", "supergroup", "channel"]),
});
const Message = z.object({ chat: Chat, migrate_to_chat_id: z.number().optional() });
const Update = z.object({
  message: Message.optional().catch(undefined),
  channel_post: Message.optional().catch(undefined),
  // Someone added the bot to a chat, or took it out.
  my_chat_member: z
    .object({ chat: Chat, new_chat_member: z.object({ status: z.string() }) })
    .optional()
    .catch(undefined),
});
const Me = z.object({ result: z.object({ username: z.string() }) });
const Updates = z.object({ result: z.array(Update) });

const UNREADABLE = "Telegram sent an answer RelayRunner can't read.";
const GONE = ["left", "kicked"];

/**
 * The bot's name, and the chats it can post to that it heard from, the latest first. The chats are
 * null when another program reads the bot's messages: Telegram gives them to its webhook or to one
 * reader at a time.
 */
export async function findTelegramChats(
  token: string,
): Promise<{ bot: string; chats: TelegramChat[] | null }> {
  if (!BOT_TOKEN.test(token)) throw new AppError("CHAT_CHANNEL_INVALID", { message: BAD_TOKEN });
  const [me, updates] = await Promise.all([
    ask(token, "getMe", Me),
    ask(token, "getUpdates", Updates),
  ]);
  if (!me) throw new AppError("CHAT_CHANNEL_REFUSED", { message: UNREADABLE });
  if (!updates) return { bot: me.result.username, chats: null };
  const chats = new Map<number, TelegramChat>();
  for (const { message, channel_post: post, my_chat_member: member } of updates.result) {
    const chat = (message ?? post ?? member)?.chat;
    if (!chat) continue;
    // Set again, so the latest one heard from comes last.
    chats.delete(chat.id);
    // A group that became a supergroup goes on under another ID.
    if (message?.migrate_to_chat_id) continue;
    if (member && GONE.includes(member.new_chat_member.status)) continue;
    chats.set(chat.id, { id: String(chat.id), name: telegramChatName(chat), type: chat.type });
  }
  return { bot: me.result.username, chats: [...chats.values()].reverse() };
}

/** What Telegram answers, or null when it refuses because something else reads the bot's messages. */
async function ask<T>(token: string, method: string, schema: z.ZodType<T>): Promise<T | null> {
  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // The error can hold the URL, and with it the token.
    throw new AppError("CHAT_CHANNEL_REFUSED", { message: "Couldn't reach Telegram." });
  }
  if (response.status === 409) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok)
    throw new AppError("CHAT_CHANNEL_REFUSED", {
      message: await refusal("telegram", "Telegram", response),
    });
  const answer = schema.safeParse(await response.json().catch(() => null));
  if (!answer.success) throw new AppError("CHAT_CHANNEL_REFUSED", { message: UNREADABLE });
  return answer.data;
}
