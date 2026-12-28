import {
  CHAT_ALERT_IDS,
  CHAT_ALERTS,
  CHAT_KINDS,
  CHAT_NAMES,
  type ChatAlert,
  type ChatKind,
} from "@relayrunner/email/catalog";
import { PlusIcon, TriangleAlertIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { timeAgo } from "@/lib/activity";
import { errorText } from "@/lib/api";
import {
  addChatChannel,
  type ChatChannel,
  removeChatChannel,
  setChatAlerts,
  testChatChannel,
} from "@/lib/chat-channels";
import { cn } from "@/lib/utils";

type Notice = { ok: boolean; text: string } | null;

/** The chats the workspace posts its alerts to, and for owners and admins, the way to change them. */
export function ChatChannelsCard({
  channels: loaded,
  workspace,
  manager,
}: {
  channels: ChatChannel[];
  workspace: string;
  manager: boolean;
}) {
  const [channels, setChannels] = useState(loaded);
  const [adding, setAdding] = useState(false);
  const update = (next: ChatChannel) =>
    setChannels(channels.map((channel) => (channel.id === next.id ? next : channel)));
  return (
    <Card className="gap-0 divide-y divide-line-soft overflow-hidden py-0">
      <CardHeader className="px-4 py-4">
        <CardTitle className="text-sm">Chat</CardTitle>
        <CardDescription>
          Post {workspace}'s alerts to Telegram, Slack or Discord.
          {!manager && " An owner or admin can change this."}
        </CardDescription>
      </CardHeader>
      {channels.map((channel) => (
        <ChannelRow
          key={channel.id}
          channel={channel}
          manager={manager}
          onChange={update}
          onRemove={() => setChannels(channels.filter(({ id }) => id !== channel.id))}
        />
      ))}
      {manager &&
        (adding ? (
          <AddChannel
            onAdd={(channel) => {
              setChannels([...channels, channel]);
              setAdding(false);
            }}
            onCancel={() => setAdding(false)}
          />
        ) : (
          <div className="px-4 py-3">
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <PlusIcon aria-hidden />
              Add a chat
            </Button>
          </div>
        ))}
    </Card>
  );
}

/** Runs one change at a time and keeps what it said. */
function useAction() {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  async function run(action: () => Promise<Notice>) {
    setPending(true);
    setNotice(null);
    try {
      setNotice(await action());
    } catch (caught) {
      setNotice({ ok: false, text: errorText(caught) });
    } finally {
      setPending(false);
    }
  }
  return { pending, notice, run };
}

function ChannelRow({
  channel,
  manager,
  onChange,
  onRemove,
}: {
  channel: ChatChannel;
  manager: boolean;
  onChange: (channel: ChatChannel) => void;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [alerts, setAlerts] = useState(channel.alerts);
  const { pending, notice, run } = useAction();
  const name = CHAT_NAMES[channel.kind];
  const count = channel.alerts.length;
  return (
    <div className="grid gap-3 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          aria-hidden
          className={cn("size-2 shrink-0 rounded-full", channel.error ? "bg-destructive" : "bg-go")}
        />
        <span className="font-medium">{name}</span>
        <span className="min-w-0 text-muted-foreground max-sm:order-last max-sm:basis-full">
          {channel.kind === "telegram" ? channel.hint : `webhook ending ${channel.hint}`} · {count}{" "}
          {count === 1 ? "alert" : "alerts"}
          {channel.lastSentAt && ` · last sent ${timeAgo(channel.lastSentAt)}`}
        </span>
        {manager && (
          <Button
            size="xs"
            variant="outline"
            className="ml-auto"
            aria-expanded={editing}
            onClick={() => {
              setAlerts(channel.alerts);
              setEditing(!editing);
            }}
          >
            {editing ? "Close" : "Edit"}
          </Button>
        )}
      </div>
      {channel.error && (
        <p className="flex items-start gap-2 text-destructive">
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>
            {channel.pausedAt
              ? `Paused ${timeAgo(channel.pausedAt)}, after days without a message getting through. ${channel.error} Send a test to start again.`
              : `The last message didn't arrive. ${channel.error}`}
          </span>
        </p>
      )}
      {editing && (
        <>
          <AlertChoices alerts={alerts} onChange={setAlerts} disabled={pending} />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={pending || !alerts.length}
              onClick={() =>
                run(async () => {
                  onChange(await setChatAlerts(channel.id, alerts));
                  setEditing(false);
                  return null;
                })
              }
            >
              Save
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() =>
                run(async () => {
                  const { sent, channel: next } = await testChatChannel(channel.id);
                  onChange(next);
                  // A failed one shows above, as any failed message does.
                  if (!sent.ok) return null;
                  return {
                    ok: true,
                    text: channel.pausedAt
                      ? `Sent. Alerts go to ${name} again.`
                      : `Sent. Check ${name}.`,
                  };
                })
              }
            >
              Send a test
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive"
              disabled={pending}
              onClick={() =>
                run(async () => {
                  await removeChatChannel(channel.id);
                  onRemove();
                  return null;
                })
              }
            >
              Remove
            </Button>
          </div>
        </>
      )}
      <NoticeText notice={notice} />
    </div>
  );
}

function AddChannel({
  onAdd,
  onCancel,
}: {
  onAdd: (channel: ChatChannel) => void;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<ChatKind>("telegram");
  const [token, setToken] = useState("");
  const [chat, setChat] = useState("");
  const [url, setUrl] = useState("");
  const [alerts, setAlerts] = useState<ChatAlert[]>(CHAT_ALERT_IDS);
  const { pending, notice, run } = useAction();
  const name = CHAT_NAMES[kind];

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      onAdd(
        await addChatChannel(kind === "telegram" ? { kind, token, chat } : { kind, url }, alerts),
      );
      return null;
    });
  }

  return (
    <form onSubmit={submit} className="grid gap-4 bg-secondary/30 px-4 py-4">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Where to post">
        {CHAT_KINDS.map((each) => (
          <Button
            key={each}
            type="button"
            size="sm"
            variant={each === kind ? "default" : "outline"}
            aria-pressed={each === kind}
            onClick={() => {
              setKind(each);
              setUrl("");
            }}
          >
            {CHAT_NAMES[each]}
          </Button>
        ))}
      </div>
      {kind === "telegram" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Bot token"
            hint="Make a bot with @BotFather. The token is stored encrypted."
          >
            <Input
              type="password"
              autoComplete="off"
              required
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </Field>
          <Field
            label="Chat ID"
            hint="A chat, group or channel the bot is in, such as -1001234567890 or @your_channel."
          >
            <Input
              autoComplete="off"
              spellCheck={false}
              required
              value={chat}
              onChange={(e) => setChat(e.target.value)}
            />
          </Field>
        </div>
      ) : (
        <Field
          label="Webhook URL"
          hint={`Make an incoming webhook for the channel in ${name}. The URL is stored encrypted.`}
        >
          <Input
            type="password"
            autoComplete="off"
            required
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </Field>
      )}
      <AlertChoices alerts={alerts} onChange={setAlerts} disabled={pending} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={pending || !alerts.length}>
          {pending ? "Posting…" : `Add ${name}`}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <span className="text-xs text-muted-foreground">
          Adding it posts a first message there.
        </span>
      </div>
      <NoticeText notice={notice} />
    </form>
  );
}

function AlertChoices({
  alerts,
  onChange,
  disabled,
}: {
  alerts: ChatAlert[];
  onChange: (alerts: ChatAlert[]) => void;
  disabled: boolean;
}) {
  return (
    <fieldset className="grid gap-1" disabled={disabled}>
      <legend className="mb-1 text-sm font-medium">Alerts to post</legend>
      {CHAT_ALERT_IDS.map((id) => (
        <label key={id} className="flex cursor-pointer gap-3 py-1.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-[var(--color-go)]"
            checked={alerts.includes(id)}
            onChange={(e) =>
              onChange(e.target.checked ? [...alerts, id] : alerts.filter((each) => each !== id))
            }
          />
          <span className="grid gap-0.5">
            <span className="font-medium">{CHAT_ALERTS[id].label}</span>
            <span className="text-muted-foreground">{CHAT_ALERTS[id].description}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function NoticeText({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return (
    <p role="status" className={cn("text-sm", notice.ok ? "text-go" : "text-destructive")}>
      {notice.text}
    </p>
  );
}
