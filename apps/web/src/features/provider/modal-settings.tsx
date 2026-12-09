// The Modal provider page's Connection tab (behind `provider-modal`): the token that connects the
// workspace's own Modal account, then, once it's connected, where and from what its sandboxes start.
import { ArrowUpRightIcon, CheckIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { timeAgo } from "@/lib/activity";
import { errorText } from "@/lib/api";
import {
  listModalEnvironments,
  listModalImages,
  type ModalConnection,
  type ModalEnvironment,
  type ModalImage,
  type ModalImageSource,
  removeModalConnection,
  saveModalConnection,
} from "@/lib/modal";
import { cn } from "@/lib/utils";
import { Row } from "./row";

type Notice = { ok: boolean; text: string } | null;

export function ModalSettings({
  connection,
  manager,
  onChange,
}: {
  /** Null when it couldn't be read. */
  connection: ModalConnection | null;
  manager: boolean;
  onChange: (connection: ModalConnection) => void;
}) {
  // Discard remounts the sandbox settings from the saved connection.
  const [resets, setResets] = useState(0);
  if (!connection)
    return (
      <Row title="Modal account" detail="Your own Modal account, where each job's sandbox runs.">
        <p className="text-sm text-destructive">The Modal connection couldn't be read.</p>
      </Row>
    );
  return (
    <>
      <Account connection={connection} manager={manager} onChange={onChange} />
      {connection.connected && (
        <Sandboxes
          // A fresh form for each saved connection, so a save or Discard resets it.
          key={`${JSON.stringify(connection)}:${resets}`}
          connection={connection}
          manager={manager}
          onChange={onChange}
          onDiscard={() => setResets((n) => n + 1)}
        />
      )}
    </>
  );
}

/** The token: a form until one is saved, then which token it is, with Replace and Disconnect. */
function Account({
  connection,
  manager,
  onChange,
}: {
  connection: ModalConnection;
  manager: boolean;
  onChange: (connection: ModalConnection) => void;
}) {
  const [replacing, setReplacing] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const { connected } = connection;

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

  const disconnect = () => {
    if (!window.confirm("Disconnect Modal? Jobs the Router sends to Modal stop starting.")) return;
    void run(async () => {
      onChange(await removeModalConnection());
      setReplacing(false);
    });
  };

  return (
    <Row
      title="Modal account"
      detail={
        connected
          ? "RelayRunner starts a sandbox for each job in this account's relayrunner app. Modal bills you."
          : "Connect a Modal token. Each job the Router sends to Modal starts a sandbox in your account, and Modal bills you."
      }
    >
      {connected && (
        <div className="flex max-w-2xl flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
          <div className="grid gap-0.5 text-sm">
            <p className="flex items-center gap-1.5 font-medium">
              <CheckIcon aria-hidden className="size-4 text-go" />
              Connected
            </p>
            <p className="text-muted-foreground">
              Token <span className="font-mono text-foreground">{connection.tokenId}</span> · secret
              ending{" "}
              <span className="font-mono text-foreground">{connection.secretHint ?? "…"}</span>
            </p>
          </div>
          {manager && !replacing && (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => setReplacing(true)}
              >
                Replace token
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                disabled={pending}
                onClick={disconnect}
              >
                Disconnect
              </Button>
            </div>
          )}
        </div>
      )}
      {manager && (!connected || replacing) && (
        <TokenForm
          replacing={replacing}
          pending={pending}
          onCancel={() => setReplacing(false)}
          onSubmit={(tokenId, tokenSecret) =>
            run(async () => {
              onChange(
                await saveModalConnection({
                  tokenId,
                  tokenSecret,
                  // Replacing the token keeps the sandbox settings.
                  ...(connection.environment ? { environment: connection.environment } : {}),
                  ...(connection.image
                    ? {
                        image: connection.image,
                        ...(connection.imageSource ? { imageSource: connection.imageSource } : {}),
                      }
                    : {}),
                  maxSandboxes: connection.maxSandboxes,
                }),
              );
              setReplacing(false);
              setNotice({ ok: true, text: "Modal accepted the token." });
            })
          }
        />
      )}
      {!manager && !connected && (
        <p className="text-sm text-muted-foreground">An owner or admin can connect Modal.</p>
      )}
      {notice && (
        <p
          role="status"
          className={cn("text-sm", notice.ok ? "text-muted-foreground" : "text-destructive")}
        >
          {notice.text}
        </p>
      )}
      {!connected && (
        <p className="text-xs text-muted-foreground">
          Once it's connected, you pick the environment, the image jobs start from, and how many
          sandboxes run at once.
        </p>
      )}
    </Row>
  );
}

function TokenForm({
  replacing,
  pending,
  onCancel,
  onSubmit,
}: {
  replacing: boolean;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (tokenId: string, tokenSecret: string) => void;
}) {
  const [tokenId, setTokenId] = useState("");
  const [tokenSecret, setTokenSecret] = useState("");
  const ready = tokenId.trim() && tokenSecret.trim();

  function submit(event: FormEvent) {
    event.preventDefault();
    if (ready) onSubmit(tokenId.trim(), tokenSecret.trim());
  }

  return (
    <form onSubmit={submit} className="grid max-w-2xl gap-3 rounded-lg border bg-card p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Token ID">
          <Input
            autoComplete="off"
            spellCheck={false}
            value={tokenId}
            onChange={(e) => setTokenId(e.target.value)}
            placeholder="ak-…"
          />
        </Field>
        <Field label="Token secret">
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={tokenSecret}
            onChange={(e) => setTokenSecret(e.target.value)}
            placeholder="as-…"
          />
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        Make one with <code>modal token new</code>, or under API tokens in Modal's settings.
        RelayRunner checks it by creating a <code>relayrunner</code> app in your account.{" "}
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
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending || !ready}>
          {replacing ? "Save token" : "Connect Modal"}
        </Button>
        {replacing && (
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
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

/** Environment, Image and Sandboxes at once, saved together from the bar under them. */
function Sandboxes({
  connection,
  manager,
  onChange,
  onDiscard,
}: {
  connection: ModalConnection;
  manager: boolean;
  onChange: (connection: ModalConnection) => void;
  onDiscard: () => void;
}) {
  const saved = imageChoice(connection);
  const [environments, setEnvironments] = useState<ModalEnvironment[] | null>(null);
  const [environment, setEnvironment] = useState(connection.environment ?? "");
  const [choice, setChoice] = useState<ImageChoice>(saved);
  const [modalImage, setModalImage] = useState(saved === "modal" ? connection.image! : "");
  const [registryImage, setRegistryImage] = useState(saved === "registry" ? connection.image! : "");
  const [images, setImages] = useState<ModalImage[] | null>(null);
  const [maxSandboxes, setMaxSandboxes] = useState(String(connection.maxSandboxes));
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [listError, setListError] = useState<string | null>(null);
  // Saved without an environment: the account's default, once the list says which that is.
  const [defaultEnvironment, setDefaultEnvironment] = useState<string | null>(null);

  useEffect(() => {
    listModalEnvironments().then(
      (items) => {
        setEnvironments(items);
        const fallback = items.find((item) => item.default)?.name ?? "";
        setDefaultEnvironment(fallback);
        if (!connection.environment) setEnvironment(fallback);
      },
      (caught) => setListError(errorText(caught)),
    );
  }, [connection.environment]);

  useEffect(() => {
    if (choice !== "modal" || environments === null) return;
    setImages(null);
    listModalImages(environment).then(setImages, (caught) => setListError(errorText(caught)));
  }, [choice, environment, environments]);

  const image =
    choice === "modal" ? modalImage.trim() : choice === "registry" ? registryImage.trim() : "";
  const limit = Number(maxSandboxes);
  const isDefault = environment === defaultEnvironment;
  const savedEnvironment = connection.environment ?? defaultEnvironment ?? "";
  const dirty =
    environment !== savedEnvironment ||
    choice !== saved ||
    (choice !== "runner" && image !== (connection.image ?? "")) ||
    limit !== connection.maxSandboxes;
  const valid =
    (choice === "runner" || image) && Number.isInteger(limit) && limit >= 1 && limit <= 50;

  async function save() {
    if (!valid || !connection.tokenId) return;
    setPending(true);
    setNotice(null);
    try {
      onChange(
        await saveModalConnection({
          tokenId: connection.tokenId,
          ...(environment && !isDefault ? { environment } : {}),
          ...(choice !== "runner" ? { image, imageSource: choice } : {}),
          maxSandboxes: limit,
        }),
      );
    } catch (caught) {
      setNotice({ ok: false, text: errorText(caught) });
      setPending(false);
    }
  }

  // The saved Image stays pickable when the list doesn't have it (an `im-…` id, or since deleted).
  const imageOptions = [
    ...(modalImage && !images?.some((item) => item.name === modalImage)
      ? [{ name: modalImage, updatedAt: null }]
      : []),
    ...(images ?? []),
  ];

  return (
    <>
      <Row
        title="Environment"
        detail="The Modal environment that holds the relayrunner app and its sandboxes."
      >
        <Select
          value={environment || undefined}
          disabled={!manager || !environments}
          onValueChange={(name) => {
            setEnvironment(name);
            // An Image belongs to one environment.
            setModalImage("");
          }}
        >
          <SelectTrigger className="w-full max-w-xs" aria-label="Environment">
            <SelectValue placeholder={environments ? "Pick one" : "Loading…"} />
          </SelectTrigger>
          <SelectContent>
            {environments?.map((item) => (
              <SelectItem key={item.name} value={item.name}>
                {item.name}
                {item.default && <span className="text-muted-foreground"> · default</span>}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Row>

      <Row
        title="Image"
        detail="What each job's sandbox starts from. RelayRunner adds Docker and the cache tools when they're missing."
      >
        <div role="radiogroup" aria-label="Image" className="grid max-w-2xl gap-2">
          <ImageOption
            value="runner"
            choice={choice}
            onPick={setChoice}
            disabled={!manager}
            title="RelayRunner's runner image"
            detail="GitHub's actions-runner image, with Docker and the cache tools. Nothing to maintain."
          />
          <ImageOption
            value="modal"
            choice={choice}
            onPick={setChoice}
            disabled={!manager}
            title="An Image in your Modal account"
            detail={`Published under a name in ${environment || "this environment"}.`}
          >
            <Select
              value={modalImage || undefined}
              disabled={!manager || !images}
              onValueChange={setModalImage}
            >
              <SelectTrigger className="w-full" aria-label="Modal Image">
                <SelectValue
                  placeholder={
                    !images ? "Loading…" : imageOptions.length ? "Pick an Image" : "None published"
                  }
                />
              </SelectTrigger>
              <SelectContent>
                {imageOptions.map((item) => (
                  <SelectItem key={item.name} value={item.name}>
                    <span className="font-mono">{item.name}</span>
                    {item.updatedAt != null && (
                      <span className="text-muted-foreground">
                        {" "}
                        · {timeAgo(item.updatedAt * 1000)}
                      </span>
                    )}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </ImageOption>
          <ImageOption
            value="registry"
            choice={choice}
            onPick={setChoice}
            disabled={!manager}
            title="An image from a registry"
            detail="Any image built on ghcr.io/actions/actions-runner."
          >
            <Input
              autoComplete="off"
              spellCheck={false}
              disabled={!manager}
              value={registryImage}
              onChange={(e) => setRegistryImage(e.target.value)}
              placeholder="ghcr.io/acme/ci-runner:latest"
              className="font-mono"
            />
          </ImageOption>
        </div>
      </Row>

      <Row
        title="Sandboxes at once"
        detail="When they're all busy, the Router sends the job to its next step, or waits for one to finish."
      >
        <div className="flex items-center gap-2 text-sm">
          <Input
            type="number"
            min={1}
            max={50}
            disabled={!manager}
            value={maxSandboxes}
            onChange={(e) => setMaxSandboxes(e.target.value)}
            className="w-20"
            aria-label="Sandboxes at once"
          />
          <span className="text-muted-foreground">of up to 50</span>
        </div>
      </Row>

      {listError && <p className="pb-4 text-sm text-destructive">{listError}</p>}
      {manager && (dirty || notice) && (
        <div className="sticky bottom-4 z-10 flex max-w-[calc(14rem+1rem+42rem)] flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3 shadow-md">
          <p className={cn("text-sm", notice ? "text-destructive" : "text-muted-foreground")}>
            {notice?.text ??
              "You have unsaved changes. Jobs keep the saved settings until you save."}
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" disabled={pending} onClick={onDiscard}>
              Discard
            </Button>
            <Button size="sm" disabled={pending || !valid || !dirty} onClick={save}>
              Save changes
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

/** One way to pick the image: a radio card, with its control under it once it's picked. */
function ImageOption({
  value,
  choice,
  onPick,
  disabled,
  title,
  detail,
  children,
}: {
  value: ImageChoice;
  choice: ImageChoice;
  onPick: (value: ImageChoice) => void;
  disabled: boolean;
  title: string;
  detail: string;
  children?: ReactNode;
}) {
  const picked = value === choice;
  return (
    <div
      className={cn(
        "grid gap-3 rounded-lg border bg-card px-4 py-3 transition-colors",
        picked ? "border-go ring-1 ring-go" : "hover:bg-muted/40",
      )}
    >
      <label className="flex cursor-pointer items-start gap-3">
        <input
          type="radio"
          name="modal-image"
          className="mt-0.5 size-4 accent-[var(--color-go)]"
          checked={picked}
          disabled={disabled}
          onChange={() => onPick(value)}
        />
        <span className="grid gap-0.5 text-sm">
          <span className="font-medium">{title}</span>
          <span className="text-muted-foreground">{detail}</span>
        </span>
      </label>
      {picked && children && <div className="pl-7">{children}</div>}
    </div>
  );
}
