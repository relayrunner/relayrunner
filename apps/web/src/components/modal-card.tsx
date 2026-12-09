import { ArrowUpRightIcon, CheckIcon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { errorText } from "@/lib/api";
import {
  getModalConnection,
  listModalEnvironments,
  listModalImages,
  type ModalConnection,
  type ModalEnvironment,
  type ModalImage,
  type ModalImageSource,
  type ModalSettings,
  removeModalConnection,
  saveModalConnection,
} from "@/lib/modal";

// The Modal provider page's Connection tab (behind `provider-modal`): connect the workspace's own
// Modal account, so the jobs the Router sends to Modal run in sandboxes there.
export function ModalCard({
  manager,
  onChange,
}: {
  manager: boolean;
  /** After a save or a removal. */
  onChange?: (connection: ModalConnection) => void;
}) {
  const [connection, setShown] = useState<ModalConnection | null>(null);
  const setConnection = (next: ModalConnection) => {
    setShown(next);
    onChange?.(next);
  };
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    getModalConnection().then(setShown, (caught) =>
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
              "RelayRunner's runner image"
            )}
            . Each job the Router sends to Modal starts a sandbox in your account, in the{" "}
            <span className="font-mono">relayrunner</span> app.
          </p>
        ) : (
          <p className="text-muted-foreground">
            Run jobs in your own Modal account. Each job the Router sends to Modal starts a sandbox
            there, and Modal bills your account.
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

type ImageChoice = "runner" | ModalImageSource;

// What the saved image setting is: RelayRunner's runner image, an Image in the Modal account, or a
// registry tag (read from the text for settings saved before the source was kept).
function imageChoice(connection: ModalConnection): ImageChoice {
  const image = connection.image;
  if (!image) return "runner";
  if (connection.imageSource) return connection.imageSource;
  return !image.startsWith("im-") && /[/:]/.test(image) ? "registry" : "modal";
}

const IMAGE_CHOICES: { value: ImageChoice; label: string }[] = [
  { value: "runner", label: "RelayRunner's runner image" },
  { value: "modal", label: "An Image in your Modal account" },
  { value: "registry", label: "An image from a registry" },
];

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
  onSubmit: (settings: ModalSettings) => void;
}) {
  const [tokenId, setTokenId] = useState(connection.tokenId ?? "");
  const [tokenSecret, setTokenSecret] = useState("");
  const [maxSandboxes, setMaxSandboxes] = useState(String(connection.maxSandboxes));
  const saved = imageChoice(connection);
  const [choice, setChoice] = useState<ImageChoice>(saved);
  const [modalImage, setModalImage] = useState(saved === "modal" ? connection.image! : "");
  const [registryImage, setRegistryImage] = useState(saved === "registry" ? connection.image! : "");
  // The environment and image pickers read the account with the saved token, so they show once
  // Modal is connected.
  const [environments, setEnvironments] = useState<ModalEnvironment[] | null>(null);
  const [environment, setEnvironment] = useState(connection.environment ?? "");
  const [images, setImages] = useState<ModalImage[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  useEffect(() => {
    if (!connection.connected) return;
    listModalEnvironments().then(
      (items) => {
        setEnvironments(items);
        // Saved without one: the account's default.
        if (!connection.environment) setEnvironment(items.find((item) => item.default)?.name ?? "");
      },
      (caught) => setListError(errorText(caught)),
    );
  }, [connection.connected, connection.environment]);

  useEffect(() => {
    if (!connection.connected || choice !== "modal" || environments === null) return;
    setImages(null);
    listModalImages(environment).then(setImages, (caught) => setListError(errorText(caught)));
  }, [connection.connected, choice, environment, environments]);

  const image =
    choice === "modal" ? modalImage.trim() : choice === "registry" ? registryImage.trim() : "";
  // A saved connection keeps its secret when the field is left blank.
  const ready =
    tokenId.trim() &&
    (connection.connected || tokenSecret.trim()) &&
    (choice === "runner" || image);
  const isDefault = environments?.find((item) => item.name === environment)?.default ?? false;
  // The saved Image stays pickable when the list doesn't have it (an `im-…` id, or since deleted).
  const imageOptions = [
    ...(modalImage && !images?.some((item) => item.name === modalImage) ? [modalImage] : []),
    ...(images ?? []).map((item) => item.name),
  ];

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    onSubmit({
      tokenId: tokenId.trim(),
      ...(tokenSecret.trim() ? { tokenSecret: tokenSecret.trim() } : {}),
      ...(environment && !isDefault ? { environment } : {}),
      ...(choice !== "runner" ? { image, imageSource: choice } : {}),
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
      {connection.connected && (
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Environment" className="min-w-0 flex-1 basis-48">
            <Select
              value={environment || undefined}
              disabled={!environments}
              onValueChange={(name) => {
                setEnvironment(name);
                // An Image belongs to one environment.
                setModalImage("");
              }}
            >
              <SelectTrigger className="w-full" aria-label="Environment">
                <SelectValue placeholder={environments ? "Pick one" : "Loading…"} />
              </SelectTrigger>
              <SelectContent>
                {environments?.map((item) => (
                  <SelectItem key={item.name} value={item.name}>
                    {item.name}
                    {item.default ? " (default)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
      )}
      {connection.connected && (
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Image" className="min-w-0 flex-1 basis-64">
            <Select value={choice} onValueChange={(value) => setChoice(value as ImageChoice)}>
              <SelectTrigger className="w-full" aria-label="Image">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {IMAGE_CHOICES.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {choice === "modal" && (
            <Field label="Modal Image" className="min-w-0 flex-1 basis-48">
              <Select
                value={modalImage || undefined}
                disabled={!images}
                onValueChange={setModalImage}
              >
                <SelectTrigger className="w-full" aria-label="Modal Image">
                  <SelectValue
                    placeholder={
                      !images ? "Loading…" : imageOptions.length ? "Pick one" : "None published"
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {imageOptions.map((name) => (
                    <SelectItem key={name} value={name} className="font-mono">
                      {name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
          {choice === "registry" && (
            <Field label="Registry image" className="min-w-0 flex-1 basis-48">
              <Input
                autoComplete="off"
                spellCheck={false}
                value={registryImage}
                onChange={(e) => setRegistryImage(e.target.value)}
                placeholder="ghcr.io/acme/ci-runner:latest"
              />
            </Field>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-3">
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
      {listError && <p className="text-destructive">{listError}</p>}
      <p className="text-xs text-muted-foreground">
        Make a token with <span className="font-mono">modal token new</span> or in Modal's settings.
        Saving checks it by creating a <span className="font-mono">relayrunner</span> app in your
        account.
        {connection.connected
          ? " Your own image should build on ghcr.io/actions/actions-runner; Docker and the cache tools are added for you on the first job. Modal Images are the ones published under a name in the environment."
          : " Once it's connected you can pick the environment and the image jobs start from."}{" "}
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
