import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import {
  isNotificationType,
  NOTIFICATION_TYPES,
  type NotificationType,
} from "@relayrunner/email/catalog";
import { ChatChannelsCard } from "@/components/chat-channels";
import { PageHeader } from "@/components/page-header";
import { SendToCard } from "@/components/send-to";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { errorText } from "@/lib/api";
import { listChatChannels } from "@/lib/chat-channels";
import {
  listNotifications,
  setNotification,
  type NotificationSetting,
  type WorkspaceNotification,
} from "@/lib/notifications";
import { canManage } from "@/lib/roles";

export const Route = createFileRoute("/_authed/_workspace/settings/notifications")({
  loader: async () => {
    const [{ notifications, sendTo }, { channels }] = await Promise.all([
      listNotifications(),
      listChatChannels(),
    ]);
    return { notifications, sendTo, channels };
  },
  component: NotificationSettingsPage,
});

type KnownSetting = NotificationSetting & { type: NotificationType };

function NotificationSettingsPage() {
  const { user, current } = Route.useRouteContext();
  const { workspace } = current;
  const { notifications, sendTo, channels } = Route.useLoaderData();
  // The API lists them in order, operator alerts only for operators; a type this build doesn't know
  // yet is left out.
  const known = notifications.filter((n): n is KnownSetting => isNotificationType(n.type));
  const yours = known.filter((n) => !n.operator);
  const operator = known.filter((n) => n.operator);
  // Every email about a workspace lists the same ones: those the person owns or admins.
  const workspaces = known.find((n) => n.workspaces)?.workspaces ?? [];
  const canPick = sendTo !== undefined && workspaces.length > 0;

  return (
    <section>
      <PageHeader title="Notifications">
        Choose which alerts reach you by email, and which ones {workspace.name} posts to a chat.
      </PageHeader>
      <div className="grid gap-4">
        <ChatChannelsCard
          key={workspace.id}
          channels={channels}
          workspace={workspace.name}
          manager={canManage(current.role)}
        />
        <EmailCard
          title="Email"
          description={`Only you get these${canPick ? "" : `, at ${user.email}`}. Security emails always send.`}
          settings={yours}
        />
        {canPick && <SendToCard account={user.email} workspaces={workspaces} sendTo={sendTo} />}
        {operator.length > 0 && (
          <EmailCard
            title="Operator alerts"
            description="These always go to the team inbox. Turn one on to also get it at your own address."
            settings={operator}
          />
        )}
      </div>
    </section>
  );
}

function EmailCard({
  title,
  description,
  settings,
}: {
  title: string;
  description?: string;
  settings: KnownSetting[];
}) {
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="grid gap-1 px-4">
        {settings.map((setting) => (
          <EmailToggle key={setting.type} setting={setting} />
        ))}
      </CardContent>
    </Card>
  );
}

function EmailToggle({ setting }: { setting: KnownSetting }) {
  const [enabled, setEnabled] = useState(setting.enabled);
  const [workspaces, setWorkspaces] = useState(setting.workspaces ?? []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { label, description } = NOTIFICATION_TYPES[setting.type];
  // With two or more workspaces, each gets its own switch; this one then turns them all on or off.
  const perWorkspace = workspaces.length > 1;
  const on = perWorkspace ? workspaces.every((w) => w.enabled) : enabled;
  const mixed = perWorkspace && !on && workspaces.some((w) => w.enabled);

  async function save(change: () => Promise<unknown>, apply: () => void, undo: () => void) {
    apply();
    setPending(true);
    setError(null);
    try {
      await change();
    } catch (caught) {
      undo();
      setError(errorText(caught));
    } finally {
      setPending(false);
    }
  }

  function toggleAll(next: boolean) {
    const before = { enabled, workspaces };
    void save(
      () => setNotification(setting.type, next),
      () => {
        setEnabled(next);
        setWorkspaces(workspaces.map((w) => ({ ...w, enabled: next })));
      },
      () => {
        setEnabled(before.enabled);
        setWorkspaces(before.workspaces);
      },
    );
  }

  function toggleWorkspace(id: string, next: boolean) {
    const update = (value: boolean) => (list: WorkspaceNotification[]) =>
      list.map((w) => (w.id === id ? { ...w, enabled: value } : w));
    void save(
      () => setNotification(setting.type, next, id),
      () => setWorkspaces(update(next)),
      () => setWorkspaces(update(!next)),
    );
  }

  return (
    <div className="grid">
      <label className="flex cursor-pointer gap-3 rounded-lg py-2 text-sm">
        <Checkbox checked={on} indeterminate={mixed} disabled={pending} onChange={toggleAll} />
        <span className="grid gap-0.5">
          <span className="font-medium">{label}</span>
          <span className="text-muted-foreground">{description}</span>
          {error && <span className="text-destructive">{error}</span>}
        </span>
      </label>
      {perWorkspace && (
        <div className="grid pb-1 pl-7">
          {workspaces.map((workspace) => (
            <label key={workspace.id} className="flex cursor-pointer gap-3 py-1 text-sm">
              <Checkbox
                checked={workspace.enabled}
                disabled={pending}
                onChange={(next) => toggleWorkspace(workspace.id, next)}
              />
              <span>{workspace.name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function Checkbox({
  checked,
  indeterminate = false,
  disabled,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  // Only settable from script: some workspaces on, some off.
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="mt-0.5 size-4 accent-[var(--color-go)]"
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}
