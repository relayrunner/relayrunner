// A runner cloud's account link on its provider page's Connection tab: what it reads, its sign-in
// ("Connect with Boat") or token, and Test, Replace and Remove once it's connected.
import { AppError, ERRORS, isErrorCode } from "@relayrunner/errors";
import {
  BILLING_PROVIDERS,
  type BillingProviderInfo,
  billingOptionValue,
} from "@relayrunner/providers";
import { heldText } from "@relayrunner/activity";
import {
  type FreeMinutesProvider,
  isFreeMinutesProvider,
  RUNNER_LABELS,
} from "@relayrunner/runner-order";
import { Link, useSearch } from "@tanstack/react-router";
import { ArrowUpRightIcon, CheckIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { FreeMinutesMeter } from "@/components/free-minutes-meter";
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
import { counted, type FreeMinutes as FreeMinutesCount } from "@/lib/free-minutes";
import { providerInfo } from "@/lib/provider-catalog";
import {
  connectProvider,
  keyEndsOn,
  type ProviderConnection,
  removeConnection,
  signInConnectUrl,
  testConnection,
} from "@/lib/provider-connections";
import { plural } from "@/lib/job-times";
import { minutes, money } from "@/lib/usage";

/** What "Connect with <provider>" came back with (?<provider>=<outcome>), in words. */
function signInOutcome(outcome: string | undefined, name: string) {
  if (outcome === "connected")
    return { ok: true, text: "Connected. The first sync starts in a moment." };
  if (outcome === "cancelled")
    return { ok: false, text: `The connection was cancelled in ${name}. Nothing changed.` };
  if (outcome === "failed")
    return { ok: false, text: `${name} couldn't be connected. Try again, or use an API key.` };
  return null;
}

export function AccountConnection({
  first,
  manager,
  organization,
  signIn,
  freeMinutes,
  onChange,
}: {
  first: ProviderConnection;
  manager: boolean;
  /** The GitHub organization this workspace is installed on. */
  organization: string | null;
  /** The provider connects through its own sign-in here ("Connect with Boat"), first. */
  signIn: boolean;
  /** Blacksmith's and Groundbox's cards only: this month's free minutes, null when unread. */
  freeMinutes?: FreeMinutesCount | null;
  /** Each time the connection changes, for the page's status. */
  onChange?: (connection: ProviderConnection) => void;
}) {
  const [connection, setShown] = useState(first);
  const setConnection = (next: ProviderConnection) => {
    setShown(next);
    onChange?.(next);
  };
  const [replacing, setReplacing] = useState(false);
  const [pending, setPending] = useState(false);
  const outcome: Record<string, string | undefined> = useSearch({ strict: false });
  const { provider, connected } = connection;
  const { name } = providerInfo(provider);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(() =>
    signInOutcome(outcome[first.provider], name),
  );
  // With a sign-in, pasting a key is the second way in, opened on request (or after a failed trip).
  const [keyOpen, setKeyOpen] = useState(() => outcome[first.provider] === "failed");
  const billing = BILLING_PROVIDERS[provider];

  async function run(action: () => Promise<void>) {
    setPending(true);
    setNotice(null);
    try {
      await action();
    } catch (caught) {
      // A missing scope is the one refusal that says how to fix the token, so name it.
      const reason =
        caught instanceof AppError
          ? scopeError(String((caught.details as { reason?: unknown })?.reason ?? ""))
          : null;
      setNotice({
        ok: false,
        text: reason ? `${name} refused the ${billing.token}: ${reason}.` : errorText(caught),
      });
    } finally {
      setPending(false);
    }
  }

  const test = () =>
    run(async () => {
      const result = await testConnection(provider);
      setConnection(result.connection);
      setNotice(
        result.ok
          ? { ok: true, text: "The token works." }
          : {
              ok: false,
              text: isErrorCode(result.error)
                ? ERRORS[result.error].message
                : (result.message ?? ""),
            },
      );
    });

  const remove = () => {
    if (!window.confirm(`Remove the ${name} token? Usage it already synced stays in your reports.`))
      return;
    void run(async () => {
      setConnection(await removeConnection(provider));
      setReplacing(false);
    });
  };

  return (
    <div className="grid gap-3 text-sm">
      {connected ? (
        <ConnectionStatus connection={connection} name={name} />
      ) : (
        <p className="text-muted-foreground">{billing.reads}</p>
      )}
      {freeMinutes !== undefined && isFreeMinutesProvider(provider) && (
        <FreeMinutes
          provider={provider}
          connected={connected}
          minutes={connected ? freeMinutes : null}
        />
      )}
      {manager && billing.command && !connected && (
        <ConnectCommand
          command={billing.command}
          name={name}
          organization={billing.githubOrganization ? organization : null}
        />
      )}
      {manager && signIn && (!connected || replacing) && (
        <div className="grid gap-2">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" asChild>
              <a href={signInConnectUrl(provider, `${window.location.pathname}?view=connection`)}>
                Connect with {name}
                <ArrowUpRightIcon aria-hidden className="size-3.5" />
              </a>
            </Button>
            {replacing && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setReplacing(false);
                  setKeyOpen(false);
                }}
              >
                Cancel
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            You sign in to {name}, or create an account, and approve read-only access for this
            workspace. You can revoke it in {name} any time.
          </p>
          {!keyOpen && (
            <button
              type="button"
              onClick={() => setKeyOpen(true)}
              className="inline-flex w-fit items-center gap-0.5 text-xs text-go hover:text-go-hover"
            >
              Use {/^[aeiou]/i.test(billing.token) ? "an" : "a"} {billing.token} instead
              <ChevronRightIcon aria-hidden className="size-3" />
            </button>
          )}
        </div>
      )}
      {manager && (!connected || replacing) && (!signIn || keyOpen) && (
        <TokenForm
          billing={billing}
          name={name}
          initialOptions={connection.options}
          pending={pending}
          replacing={replacing}
          // Under a sign-in, Cancel folds the key form away; the sign-in has its own Cancel.
          onCancel={signIn ? () => setKeyOpen(false) : () => setReplacing(false)}
          cancellable={replacing || signIn}
          secondary={signIn}
          onSubmit={(token, options) =>
            run(async () => {
              const next = await connectProvider(provider, token, options);
              setConnection(next);
              setReplacing(false);
              setKeyOpen(false);
              setNotice({
                ok: true,
                text: billing.limitsOnly
                  ? "Connected. The Router reads it from the next job on."
                  : "Connected. The first sync starts in a moment.",
              });
            })
          }
        />
      )}
      {manager && connected && !replacing && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={pending} onClick={test}>
            Test token
          </Button>
          <Button size="sm" variant="outline" disabled={pending} onClick={() => setReplacing(true)}>
            {signIn ? "Reconnect" : "Replace token"}
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={remove}>
            Remove
          </Button>
        </div>
      )}
      {!manager && !connected && (
        <p className="text-muted-foreground">An owner or admin can connect {name}.</p>
      )}
      {notice && (
        <p role="status" className={notice.ok ? "text-muted-foreground" : "text-destructive"}>
          {notice.text}
        </p>
      )}
    </div>
  );
}

function ConnectionStatus({ connection, name }: { connection: ProviderConnection; name: string }) {
  const { accountName, tokenHint, lastSyncedAt, failure, error, recent, thisMonth, keyEndsAt } =
    connection;
  const facts = [
    accountName,
    // A key the provider's own sign-in made has no characters to show, only how it was made.
    tokenHint &&
      (tokenHint.endsWith("sign-in") ? `Connected with ${tokenHint}` : `Token ending ${tokenHint}`),
    lastSyncedAt ? `Synced ${timeAgo(lastSyncedAt)}` : "Waiting for the first sync",
  ].filter(Boolean);
  return (
    <div className="grid gap-1">
      <p className="text-muted-foreground">{facts.join(" · ")}</p>
      {BILLING_PROVIDERS[connection.provider].limitsOnly ? (
        <p>{BILLING_PROVIDERS[connection.provider].reads}</p>
      ) : thisMonth ? (
        // The provider bills by the month, with nothing per job.
        lastSyncedAt && (
          <p>
            {minutes(thisMonth.minutes)} runner minutes this month
            {thisMonth.costUsd != null && `, ${money(thisMonth.costUsd)} billed so far`}.
          </p>
        )
      ) : BILLING_PROVIDERS[connection.provider].costOnly ? (
        // The provider says what each job cost, not how long it ran.
        lastSyncedAt && (
          <p>
            {plural(recent.jobs, "job")} in the last 30 days
            {recent.costUsd != null && `, ${money(recent.costUsd)} billed`}.
          </p>
        )
      ) : (
        lastSyncedAt && (
          <p>
            {plural(recent.jobs, "job")} and {minutes(recent.billableMinutes)}{" "}
            {connection.provider === "blacksmith"
              ? // Blacksmith bills minutes times vCPUs: a minute on 4 vCPU is 4 of these.
                "vCPU minutes"
              : "billable minutes"}{" "}
            in the last 30 days
            {recent.costUsd != null && `, ${money(recent.costUsd)} billed`}.
          </p>
        )
      )}
      {keyEndsAt && failure === null && new Date(keyEndsAt) > new Date() && (
        <p className="text-muted-foreground">
          Expires by {keyEndsOn(keyEndsAt)}: without a card on {name}, a key lasts 7 days at most.
          After that the Router still sends one job at a time there, but can't read the credit until
          you paste a new key.
        </p>
      )}
      {failure === "token_rejected" && keyEndsAt && (
        <p>
          This key has stopped working. Without a card on {name}, a key lasts 7 days at most. The
          Router still sends one job at a time there. Paste a new key so it can read the credit
          again, or add a card on {name} first for a key that lasts.
        </p>
      )}
      {failure === "token_rejected" && !keyEndsAt && (
        <p className="text-destructive">
          {scopeError(error)
            ? `${name} refused this ${BILLING_PROVIDERS[connection.provider].token}: ${scopeError(error)}. Replace it with one that has that scope.`
            : `${name} stopped accepting this token. Paste a new one.`}
        </p>
      )}
      {failure === "error" && <p className="text-destructive">The last sync failed: {error}</p>}
    </div>
  );
}

function TokenForm({
  billing,
  name,
  initialOptions,
  pending,
  replacing,
  cancellable,
  secondary,
  onCancel,
  onSubmit,
}: {
  billing: BillingProviderInfo;
  name: string;
  initialOptions: Record<string, string>;
  pending: boolean;
  replacing: boolean;
  /** Show Cancel beside the submit button. */
  cancellable: boolean;
  /** The second way in, under a sign-in: its button shouldn't compete with the sign-in's. */
  secondary: boolean;
  onCancel: () => void;
  onSubmit: (token: string, options: Record<string, string>) => void;
}) {
  const [token, setToken] = useState("");
  const [options, setOptions] = useState(initialOptions);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (token.trim()) onSubmit(token.trim(), options);
  }

  return (
    <form onSubmit={submit} className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <Field label={billing.token} className="min-w-0 flex-1 basis-64">
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={`Paste your ${name} token`}
          />
        </Field>
        {billing.options?.map((option) =>
          "choices" in option ? (
            <Field key={option.key} label={option.label}>
              <Select
                value={options[option.key]}
                onValueChange={(value) => setOptions({ ...options, [option.key]: value })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {option.choices.map((choice) => (
                    <SelectItem key={choice.value} value={choice.value}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : (
            <Field key={option.key} label={option.label} className="min-w-0 basis-48">
              <Input
                autoComplete="off"
                spellCheck={false}
                value={options[option.key] ?? ""}
                onChange={(e) => setOptions({ ...options, [option.key]: e.target.value })}
                placeholder={option.placeholder}
              />
            </Field>
          ),
        )}
        <div className="flex gap-2">
          <Button
            type="submit"
            variant={secondary ? "outline" : "default"}
            disabled={
              pending ||
              !token.trim() ||
              !!billing.options?.some((o) => !billingOptionValue(o, options[o.key] ?? ""))
            }
          >
            {replacing ? "Save" : "Connect"}
          </Button>
          {cancellable && (
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        <Help text={billing.tokenHelp} />{" "}
        <a
          href={billing.tokenUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-0.5 text-go hover:text-go-hover"
        >
          Open {name}
          <ArrowUpRightIcon aria-hidden className="size-3" />
        </a>
      </p>
      {billing.scopes && <Scopes scopes={billing.scopes} />}
    </form>
  );
}

/** A command that connects the provider from a terminal, with a copy button. */
function ConnectCommand({
  command,
  name,
  organization,
}: {
  command: string;
  name: string;
  organization: string | null;
}) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  return (
    <div className="grid gap-2">
      <p>
        Run this in a terminal as a {name} org admin. It opens your browser to approve an org token
        {organization ? (
          <>
            {" "}
            for <strong>{organization}</strong>, the GitHub organization this workspace is on
          </>
        ) : (
          " for this workspace's GitHub organization"
        )}
        , and sends only that token here.
      </p>
      <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2">
        <code className="min-w-0 flex-1 truncate font-mono text-xs">{command}</code>
        <Button size="sm" variant="ghost" onClick={copy} aria-label="Copy command">
          {copied ? (
            <CheckIcon aria-hidden className="size-4" />
          ) : (
            <CopyIcon aria-hidden className="size-4" />
          )}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        The computer needs to be signed in with <code>relayrunner login</code>. Or paste a token
        below.
      </p>
    </div>
  );
}

/**
 * Once Blacksmith or Groundbox is connected, this month's free minutes (and for Groundbox, whether
 * it's holding jobs).
 */
function FreeMinutes({
  provider,
  connected,
  minutes,
}: {
  provider: FreeMinutesProvider;
  connected: boolean;
  minutes: FreeMinutesCount | null;
}) {
  const label = RUNNER_LABELS[provider];
  const router = (text: string) => (
    <Link to="/router" className="text-go hover:text-go-hover">
      {text}
    </Link>
  );
  if (!connected) return null;
  const held = minutes?.held ? (
    <p className="text-destructive">
      {heldText(label, { reason: minutes.held })}, so the Router passes its jobs on.
    </p>
  ) : null;
  if (!counted(minutes)) return held;
  return (
    <>
      <FreeMinutesMeter provider={provider} minutes={minutes} />
      <p className="text-muted-foreground">
        Set a limit on the {label} step in the {router("Router")}.
      </p>
      {held}
    </>
  );
}

/** The scopes a token needs, by the token field, so it's made right the first time. */
function Scopes({ scopes }: { scopes: NonNullable<BillingProviderInfo["scopes"]> }) {
  return (
    <div className="grid gap-1.5 rounded-md border bg-muted/40 px-3 py-2.5 text-xs">
      <p className="font-medium">Scopes to give it</p>
      <ul className="grid gap-1">
        {scopes.map(({ scope, for: purpose }) => (
          <li key={scope} className="flex flex-wrap items-baseline gap-x-2">
            <code className="rounded bg-background px-1.5 py-0.5 font-mono">{scope}</code>
            <span className="text-muted-foreground">{purpose}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A provider's "missing scope" reason, which says how to fix the token; other refusals don't. */
function scopeError(error: string | null): string | null {
  const match = error?.match(/"message":"([^"]*scope[^"]*)"/i);
  return match ? match[1]!.charAt(0).toLowerCase() + match[1]!.slice(1) : null;
}

function Help({ text }: { text: string }) {
  return text
    .split("`")
    .map((part, i) => (i % 2 ? <code key={i}>{part}</code> : <span key={i}>{part}</span>));
}
