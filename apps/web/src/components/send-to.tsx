import { useRouter } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { NoticeText, useAction } from "@/components/chat-action";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { pickSendTo, type SendTo } from "@/lib/notifications";

// The menu's own entries; neither can be an email address.
const ACCOUNT = "account";
const ANOTHER = "another";

/** The address each workspace's emails go to, for the workspaces the person owns or admins. */
export function SendToCard({
  account,
  workspaces,
  sendTo,
}: {
  account: string;
  workspaces: { id: string; name: string }[];
  sendTo: SendTo[];
}) {
  const router = useRouter();
  const waiting = sendTo.some(({ confirmed }) => !confirmed);
  // They confirm in another tab, so look again when they come back to this one.
  useEffect(() => {
    if (!waiting) return;
    const back = () => {
      if (document.visibilityState === "visible") void router.invalidate();
    };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [waiting, router]);
  const confirmed = [...new Set(sendTo.filter((each) => each.confirmed).map(({ email }) => email))];
  return (
    <Card className="gap-0 divide-y divide-line-soft overflow-hidden py-0">
      <CardHeader className="px-4 py-4">
        <CardTitle className="text-sm">Send to</CardTitle>
        <CardDescription>
          Pick where you get each workspace's emails. Security emails always go to {account}.
        </CardDescription>
      </CardHeader>
      {workspaces.map((workspace) => (
        <WorkspaceRow
          key={workspace.id}
          workspace={workspace}
          account={account}
          confirmed={confirmed}
          picked={sendTo.find(({ workspaceId }) => workspaceId === workspace.id)}
        />
      ))}
    </Card>
  );
}

function WorkspaceRow({
  workspace,
  account,
  confirmed,
  picked,
}: {
  workspace: { id: string; name: string };
  account: string;
  confirmed: string[];
  picked: SendTo | undefined;
}) {
  const router = useRouter();
  const { pending, notice, run } = useAction();
  const [typing, setTyping] = useState(false);
  const pick = (email: string | null, sent?: string) =>
    run(async () => {
      await pickSendTo(workspace.id, email);
      await router.invalidate();
      setTyping(false);
      return sent ? { ok: true, text: sent } : null;
    });
  function change(value: string) {
    if (value === ANOTHER) return setTyping(true);
    setTyping(false);
    void pick(value === ACCOUNT ? null : value);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void pick(String(new FormData(event.currentTarget).get("email")).trim());
  }
  const waiting = picked && !picked.confirmed ? picked.email : null;
  const addresses = waiting ? [...confirmed, waiting] : confirmed;
  return (
    <div className="grid grid-cols-1 gap-3 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="min-w-0 font-medium break-words max-sm:basis-full">{workspace.name}</span>
        <Select
          value={typing ? ANOTHER : (picked?.email ?? ACCOUNT)}
          onValueChange={change}
          disabled={pending}
        >
          <SelectTrigger
            size="sm"
            className="w-72 max-w-full min-w-0 max-sm:w-full sm:ml-auto"
            aria-label={`Send ${workspace.name}'s emails to`}
          >
            <span className="min-w-0 truncate">
              <SelectValue />
            </span>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ACCOUNT}>{account}</SelectItem>
            {addresses.map((email) => (
              <SelectItem key={email} value={email}>
                {email}
              </SelectItem>
            ))}
            <SelectSeparator />
            <SelectItem value={ANOTHER}>Another address</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {typing && (
        <form className="flex flex-wrap items-center gap-2 sm:justify-end" onSubmit={submit}>
          <Input
            name="email"
            type="email"
            required
            maxLength={254}
            autoFocus
            autoComplete="email"
            placeholder="you@company.com"
            aria-label={`New address for ${workspace.name}'s emails`}
            className="h-8 w-72 max-sm:w-full"
          />
          <Button size="sm" type="submit" disabled={pending}>
            Send link
          </Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => setTyping(false)}>
            Cancel
          </Button>
        </form>
      )}
      {waiting && !typing && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-muted-foreground">
          <p className="min-w-0 flex-1 basis-64 [overflow-wrap:anywhere]">
            Open the link we sent to {waiting} to confirm it. Until then, {workspace.name}'s emails
            go to {account}.
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => pick(waiting, "Sent another link.")}
          >
            Send again
          </Button>
        </div>
      )}
      <NoticeText notice={notice} />
    </div>
  );
}
