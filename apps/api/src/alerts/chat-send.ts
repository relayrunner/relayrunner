/**
 * Posts plain text to a chat: a Telegram bot's sendMessage, or a Slack or Discord incoming webhook.
 * Only those three hosts are ever called, so nobody can point an alert at another address. A target
 * is a secret: anyone who has it can post there, so it never goes in a log or an error.
 */
import { CHAT_NAMES, type ChatKind } from "@relayrunner/email/catalog";
import { z } from "zod";
import { esc } from "../operator/notify.ts";

export type ChatTarget =
  | { kind: "telegram"; token: string; chat: string }
  | { kind: "slack" | "discord"; url: string };

/** `chat` is the name Telegram gave the chat it posted to. */
export type ChatResult = { ok: true; chat?: string } | { ok: false; error: string };

export const TIMEOUT_MS = 5_000;
// Telegram takes 4,096 characters and Discord 2,000. Slack takes far more, but nobody reads it.
const MAX_CHARS: Record<ChatKind, number> = { telegram: 4_000, slack: 4_000, discord: 1_900 };

export const BOT_TOKEN = /^\d{5,20}:[\w-]{30,100}$/;
export const BAD_TOKEN = "Paste the whole bot token from @BotFather, like 123456789:AAE…";
// A chat's number (negative for a group or channel), or a public channel's @name.
const TELEGRAM_CHAT = /^(-?\d{1,20}|@\w{4,32})$/;

/** A chat as Telegram describes it: a group or channel has a title, and a person a name. */
export const TelegramChatAnswer = z.object({
  id: z.number(),
  title: z.string().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});

export const telegramChatName = (chat: z.infer<typeof TelegramChatAnswer>) =>
  chat.title ||
  [chat.first_name, chat.last_name].filter(Boolean).join(" ") ||
  chat.username ||
  String(chat.id);

const WEBHOOKS = {
  slack: { hosts: ["hooks.slack.com"], path: /^\/services\/\w+\/\w+\/\w+$/ },
  discord: {
    hosts: ["discord.com", "discordapp.com"],
    path: /^\/api\/webhooks\/\d+\/[\w-]+$/,
  },
};

/** The target as it's saved, or why it can't be one. */
export function readTarget(input: ChatTarget): { target: ChatTarget } | { problem: string } {
  if (input.kind === "telegram") {
    if (!BOT_TOKEN.test(input.token)) return { problem: BAD_TOKEN };
    if (!TELEGRAM_CHAT.test(input.chat))
      return { problem: "Enter the chat's ID, like -1001234567890, or a public channel's @name." };
    return { target: { kind: "telegram", token: input.token, chat: input.chat } };
  }
  const { hosts, path } = WEBHOOKS[input.kind];
  const url = URL.canParse(input.url) ? new URL(input.url) : null;
  if (url?.protocol !== "https:" || !hosts.includes(url.host) || !path.test(url.pathname))
    return {
      problem: `Paste the webhook URL ${CHAT_NAMES[input.kind]} gave you. It starts with https://${hosts[0]}/.`,
    };
  // Discord posts to a thread of the channel when the URL names one.
  const thread = input.kind === "discord" ? url.searchParams.get("thread_id") : null;
  if (thread !== null && !/^\d{1,20}$/.test(thread))
    return { problem: "The webhook URL's thread_id has to be the thread's ID, all digits." };
  const query = thread === null ? "" : `?thread_id=${thread}`;
  return { target: { kind: input.kind, url: `https://${url.host}${url.pathname}${query}` } };
}

/** What the dashboard shows of a target until a message names its chat: the ID, or the webhook's end. */
export const targetHint = (target: ChatTarget) =>
  target.kind === "telegram" ? target.chat : new URL(target.url).pathname.slice(-4);

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

function request(target: ChatTarget, message: string) {
  const text = clip(message, MAX_CHARS[target.kind]);
  switch (target.kind) {
    case "telegram":
      return {
        url: `https://api.telegram.org/bot${target.token}/sendMessage`,
        body: { chat_id: target.chat, text, link_preview_options: { is_disabled: true } },
      };
    case "slack":
      return { url: target.url, body: { text: esc(text), unfurl_links: false } };
    case "discord":
      // No name in an alert may ping anyone.
      return { url: target.url, body: { content: text, allowed_mentions: { parse: [] } } };
  }
}

export async function postToChat(
  target: ChatTarget,
  message: string,
  fetcher: typeof fetch = fetch,
): Promise<ChatResult> {
  const name = CHAT_NAMES[target.kind];
  const { url, body } = request(target, message);
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) {
      if (target.kind === "telegram") return { ok: true, chat: await postedTo(response) };
      await response.body?.cancel();
      return { ok: true };
    }
    return { ok: false, error: await refusal(target.kind, name, response) };
  } catch {
    // The error can hold the URL, and with it the secret.
    return { ok: false, error: `Couldn't reach ${name}.` };
  }
}

const Posted = z.object({ result: z.object({ chat: TelegramChatAnswer }) });

/** The name of the chat Telegram says it posted to. The message arrived whether or not it's there. */
async function postedTo(response: Response) {
  const answer = Posted.safeParse(await response.json().catch(() => null));
  return answer.success ? telegramChatName(answer.data.result.chat) : undefined;
}

export async function refusal(kind: ChatKind, name: string, response: Response) {
  if (kind !== "telegram") {
    await response.body?.cancel();
    return [401, 403, 404, 410].includes(response.status)
      ? `${name} doesn't take messages on that webhook any more.`
      : `${name} answered ${response.status}.`;
  }
  // Telegram answers 404 for a token it can't read and 401 for one that was revoked.
  if (response.status === 401 || response.status === 404)
    return "Telegram doesn't know that bot token.";
  const answer = (await response.json().catch(() => null)) as { description?: unknown } | null;
  const said = typeof answer?.description === "string" ? answer.description.slice(0, 200) : null;
  return said ? `Telegram said: ${said}` : `Telegram answered ${response.status}.`;
}
