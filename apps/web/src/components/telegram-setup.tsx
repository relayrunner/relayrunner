import { type ChatAlert, DEFAULT_CHAT_ALERTS } from "@relayrunner/email/catalog";
import { ExternalLinkIcon, LoaderCircleIcon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { AlertChoices } from "@/components/alert-choices";
import { NoticeText, useAction } from "@/components/chat-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type ChatTarget,
  findTelegramChats,
  type TelegramBot,
  type TelegramChat,
} from "@/lib/chat-channels";

const CHAT_TYPES: Record<TelegramChat["type"], string> = {
  private: "direct",
  group: "group",
  supergroup: "group",
  channel: "channel",
};

// How often the page looks for the bot's chats: often at first, then slowly when it's left open.
const LOOK_MS = 3_000;
const SLOW_AFTER_MS = 5 * 60_000;
const SLOW_LOOK_MS = 30_000;

/** Connects a Telegram chat: paste a bot's token, then pick a chat the bot heard from. */
export function TelegramSetup({
  onConnect,
  onCancel,
}: {
  onConnect: (target: ChatTarget, alerts: ChatAlert[]) => Promise<void>;
  onCancel: () => void;
}) {
  const [token, setToken] = useState("");
  const [bot, setBot] = useState<TelegramBot | null>(null);
  // The chat someone chose. Until they do, the latest one the bot heard from is.
  const [picked, setPicked] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const [alerts, setAlerts] = useState<ChatAlert[]>(DEFAULT_CHAT_ALERTS);
  const { pending, notice, run } = useAction();

  const chats = bot?.chats ?? [];
  const chat = chats.find(({ id }) => id === picked) ?? chats[0];
  // With another program reading the bot's messages, its chats can't be found.
  const byId = typing || bot?.chats === null;
  useLook(bot && !byId && !pending ? token : null, setBot);

  const readToken = (value: string) =>
    run(async () => {
      setBot(await findTelegramChats(value.trim()));
      return null;
    });
  function changeToken(value: string) {
    setToken(value.trim());
    // More than a character at once was pasted, so there's nothing left to type.
    if (value.trim().length - token.length > 1) void readToken(value);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!bot) return void readToken(token);
    const to = byId ? typed.trim() : chat?.id;
    if (to)
      void run(async () => {
        await onConnect({ kind: "telegram", token, chat: to }, alerts);
        return null;
      });
  }

  return (
    <form onSubmit={submit} className="grid gap-3 px-4 py-3 text-sm">
      <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">Telegram</span>
        {bot && (
          <a
            href={`https://t.me/${bot.bot}`}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 break-all text-primary underline underline-offset-4"
          >
            @{bot.bot}
          </a>
        )}
        <span className="ml-auto flex items-center gap-1">
          {bot?.chats && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => setTyping(!typing)}
            >
              {typing ? "Find my chats" : "Enter a chat ID"}
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        </span>
      </div>
      {!bot ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="password"
            autoComplete="off"
            autoFocus
            required
            aria-label="Bot token"
            placeholder="Paste your bot's token"
            className="min-w-0 flex-1 max-sm:basis-full"
            value={token}
            disabled={pending}
            onChange={(e) => changeToken(e.target.value)}
          />
          {token ? (
            <Button type="submit" disabled={pending}>
              {pending ? "Checking…" : "Continue"}
            </Button>
          ) : (
            <Button asChild variant="outline">
              <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">
                Open BotFather
                <ExternalLinkIcon aria-hidden />
              </a>
            </Button>
          )}
        </div>
      ) : byId ? (
        <div className="grid gap-2">
          {bot.chats === null && (
            <p>Another program uses this bot, so its chats can't be found. Enter the chat ID.</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Input
              autoComplete="off"
              autoFocus
              spellCheck={false}
              required
              aria-label="Chat ID"
              placeholder="-1001234567890 or @your_channel"
              className="min-w-0 max-w-md flex-1"
              value={typed}
              disabled={pending}
              onChange={(e) => setTyped(e.target.value)}
            />
          </div>
        </div>
      ) : chat ? (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={chat.id}
            onValueChange={setPicked}
            // Someone who looked at the menu and left the chat as it was chose it too.
            onOpenChange={(open) => open && setPicked(chat.id)}
            disabled={pending}
          >
            <SelectTrigger aria-label="Chat" className="w-80 max-w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {chats.map(({ id, name, type }) => (
                <SelectItem key={id} value={id}>
                  <span className="truncate">{name}</span>
                  <span className="text-muted-foreground">{CHAT_TYPES[type]}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : (
        <p role="status" className="flex items-center gap-2 text-muted-foreground">
          <LoaderCircleIcon
            aria-hidden
            className="size-4 shrink-0 animate-spin motion-reduce:animate-none"
          />
          Add the bot to a group or channel, or send it a message
        </p>
      )}
      {bot && <AlertChoices alerts={alerts} onChange={setAlerts} disabled={pending} />}
      <NoticeText notice={notice} />
      {bot && (
        <Button
          type="submit"
          className="justify-self-start"
          disabled={pending || !alerts.length || !(byId || chat)}
        >
          {pending ? "Connecting…" : "Connect"}
        </Button>
      )}
    </form>
  );
}

/**
 * Looks for the bot's chats again and again while there's a token, and at once when someone comes
 * back from Telegram, since a phone stops a page's timers while another app is open.
 */
function useLook(token: string | null, onFound: (bot: TelegramBot) => void) {
  useEffect(() => {
    if (!token) return;
    let live = true;
    let looking = false;
    let timer: ReturnType<typeof setTimeout>;
    let since = Date.now();
    const wait = () => {
      timer = setTimeout(look, Date.now() - since < SLOW_AFTER_MS ? LOOK_MS : SLOW_LOOK_MS);
    };
    async function look() {
      if (looking) return;
      looking = true;
      // Telegram refuses two readers at once, so a second tab can make one look fail. The next one
      // makes up for it.
      const next = await findTelegramChats(token!).catch(() => null);
      looking = false;
      if (!live) return;
      if (next?.chats) onFound(next);
      wait();
    }
    const back = () => {
      if (document.visibilityState !== "visible" || looking) return;
      since = Date.now();
      clearTimeout(timer);
      void look();
    };
    wait();
    document.addEventListener("visibilitychange", back);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, [token, onFound]);
}
