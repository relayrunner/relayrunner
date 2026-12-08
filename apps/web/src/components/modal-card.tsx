import { ArrowUpRightIcon, CheckIcon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { errorText } from "@/lib/api";
import {
  getModalConnection,
  type ModalConnection,
  removeModalConnection,
  saveModalConnection,
} from "@/lib/modal";

// Settings › Providers › Modal (behind `provider-modal`): connect the workspace's own Modal account,
// so jobs with `runs-on: relayrunner-modal` run in sandboxes there.
export function ModalCard({ manager }: { manager: boolean }) {
  const [connection, setConnection] = useState<ModalConnection | null>(null);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    getModalConnection().then(setConnection, (caught) =>
      setNotice({ ok: false, text: errorText(caught) }),
    );
  }, []);

  async function run(action: () => Promise<void>) {
    setPending(true);
    setNotice(null);
    try {
      await action();
    } catch (caught) {
      setNotice({ ok: false, text: errorText(caught) });
    } finally {
      setPending(false);
    }
  }

  const remove = () => {
    if (!window.confirm("Remove the Modal token? Jobs on relayrunner-modal stop starting.")) return;
    void run(async () => {
      setConnection(await removeModalConnection());
      setEditing(false);
    });
  };

  const connected = connection?.connected ?? false;
  return (
    <Card className="py-4">
      <CardHeader className="flex flex-row items-center justify-between gap-3 px-4">
        <CardTitle className="text-sm">Modal</CardTitle>
        {connected && (
          <span className="flex items-center gap-1 text-sm text-muted-foreground">
            <CheckIcon aria-hidden className="size-4 text-go" />
            Connected
          </span>
        )}
      </CardHeader>
      <CardContent className="grid gap-3 px-4 text-sm">
        {connected && connection ? (
          <p className="text-muted-foreground">
            Token <span className="font-mono">{connection.tokenId}</span> (secret ending{" "}
            <span className="font-mono">{connection.secretHint ?? "…"}</span>)
            {connection.environment ? ` in the ${connection.environment} environment` : ""}. Up to{" "}
            {connection.maxSandboxes} sandboxes run at once, from{" "}
            {connection.image ? (
              <span className="font-mono">{connection.image}</span>
            ) : (
              "GitHub's runner image"
            )}
            . Jobs with <span className="font-mono">runs-on: relayrunner-modal</span> start a
            sandbox in your Modal account, in the <span className="font-mono">relayrunner</span>{" "}
            app.
          </p>
        ) : (
          <p className="text-muted-foreground">
            Run jobs in your own Modal account. Each job with{" "}
            <span className="font-mono">runs-on: relayrunner-modal</span> starts a sandbox there,
            and Modal bills your account.
          </p>
        )}
        {connection && manager && (!connected || editing) && (
          <ModalForm
            connection={connection}
            pending={pending}
            cancellable={connected}
            onCancel={() => setEditing(false)}
            onSubmit={(settings) =>
              run(async () => {
                setConnection(await saveModalConnection(settings));
                setEditing(false);
                setNotice({ ok: true, text: "Modal accepted the token." });
              })
            }
          />
        )}
        {connected && manager && !editing && (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={pending} onClick={() => setEditing(true)}>
              Change
            </Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={remove}>
              Remove
            </Button>
          </div>
        )}
        {notice && (
          <p className={notice.ok ? "text-muted-foreground" : "text-destructive"}>{notice.text}</p>
        )}
      </CardContent>
    </Card>
  );
}

function ModalForm({
  connection,
  pending,
  cancellable,
  onCancel,
  onSubmit,
}: {
  connection: ModalConnection;
  pending: boolean;
  cancellable: boolean;
  onCancel: () => void;
  onSubmit: (settings: {
    tokenId: string;
    tokenSecret?: string;
    environment?: string;
    image?: string;
    maxSandboxes: number;
  }) => void;
}) {
  const [tokenId, setTokenId] = useState(connection.tokenId ?? "");
  const [tokenSecret, setTokenSecret] = useState("");
  const [environment, setEnvironment] = useState(connection.environment ?? "");
  const [image, setImage] = useState(connection.image ?? "");
  const [maxSandboxes, setMaxSandboxes] = useState(String(connection.maxSandboxes));
  // A saved connection keeps its secret when the field is left blank.
  const ready = tokenId.trim() && (connection.connected || tokenSecret.trim());

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    onSubmit({
      tokenId: tokenId.trim(),
      ...(tokenSecret.trim() ? { tokenSecret: tokenSecret.trim() } : {}),
      ...(environment.trim() ? { environment: environment.trim() } : {}),
      ...(image.trim() ? { image: image.trim() } : {}),
      maxSandboxes: Number(maxSandboxes) || 1,
    });
  }

  return (
    <form onSubmit={submit} className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Token ID" className="min-w-0 flex-1 basis-48">
          <Input
            autoComplete="off"
            spellCheck={false}
            value={tokenId}
            onChange={(e) => setTokenId(e.target.value)}
            placeholder="ak-…"
          />
        </Field>
        <Field label="Token secret" className="min-w-0 flex-1 basis-48">
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={tokenSecret}
            onChange={(e) => setTokenSecret(e.target.value)}
            placeholder={connection.connected ? "Leave blank to keep it" : "as-…"}
          />
        </Field>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Environment (optional)" className="min-w-0 flex-1 basis-48">
          <Input
            autoComplete="off"
            spellCheck={false}
            value={environment}
            onChange={(e) => setEnvironment(e.target.value)}
            placeholder="Your account's default"
          />
        </Field>
        <Field label="Image (optional)" className="min-w-0 flex-1 basis-48">
          <Input
            autoComplete="off"
            spellCheck={false}
            value={image}
            onChange={(e) => setImage(e.target.value)}
            placeholder="GitHub's runner image"
          />
        </Field>
        <Field label="Sandboxes at once" className="w-36">
          <Input
            type="number"
            min={1}
            max={50}
            value={maxSandboxes}
            onChange={(e) => setMaxSandboxes(e.target.value)}
          />
        </Field>
        <div className="flex gap-2">
          <Button type="submit" disabled={pending || !ready}>
            {connection.connected ? "Save" : "Connect"}
          </Button>
          {cancellable && (
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        Make a token with <span className="font-mono">modal token new</span> or in Modal's settings.
        Saving checks it by creating a <span className="font-mono">relayrunner</span> app in your
        account. For the image, give a Modal Image name or id from your account, or a registry tag.
        Build it from <span className="font-mono">ghcr.io/actions/actions-runner</span>; Docker and
        the cache tools are added for you on the first job.{" "}
        <a
          href="https://modal.com/settings/tokens"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-0.5 text-go hover:text-go-hover"
        >
          Open Modal
          <ArrowUpRightIcon aria-hidden className="size-3" />
        </a>
      </p>
    </form>
  );
}
