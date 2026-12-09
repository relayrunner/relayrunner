// A provider page's Connection tab: its GitHub App, the account link that reads its billing and
// limits (what Settings › Providers used to hold), its included minutes and its Router steps.
import { providerPlans } from "@relayrunner/providers";
import type { RunnerStep } from "@relayrunner/runner-order";
import { isFreeMinutesProvider } from "@relayrunner/runner-order";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, CheckIcon, CircleDashedIcon, TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import { IncludedMinutes } from "@/components/actions-minutes";
import { SectionBoundary } from "@/components/error-boundary";
import { Button } from "@/components/ui/button";
import { providerInfo } from "@/lib/provider-catalog";
import { type ProviderConnection, signInConnectUrl } from "@/lib/provider-connections";
import { cn } from "@/lib/utils";
import { AccountConnection } from "./account";
import { type ProviderSetup, type SetupStatus, setupStatus } from "./setup";

/** Done, or still to do. */
export function Mark({ done }: { done: boolean }) {
  return done ? (
    <CheckIcon aria-hidden className="size-4 shrink-0 text-go" />
  ) : (
    <CircleDashedIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
  );
}

const CHIP =
  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap";

/**
 * "Connected", or how many of its setup steps are done, beside the provider's name. When the
 * provider stopped accepting its token, "Reconnect" instead, linking to the Connection tab.
 */
export function SetupChip({ provider, status }: { provider: string; status: SetupStatus }) {
  if (status.rejected)
    return (
      <Link
        to="/providers/$provider"
        params={{ provider }}
        search={{ view: "connection" }}
        className={cn(CHIP, "border-run/40 text-run hover:bg-run/10")}
        title={`${providerInfo(provider).name} stopped accepting the token. Paste a new one or sign in again.`}
      >
        <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
        Reconnect
      </Link>
    );
  const done = status.done === status.total;
  return (
    <span className={cn(CHIP, done ? "text-foreground" : "border-dashed text-muted-foreground")}>
      <Mark done={done} />
      {done ? "Connected" : `Set up ${status.done} of ${status.total}`}
    </span>
  );
}

/**
 * Across the top of a provider's Overview while the provider refuses its token, so nobody has to
 * find the Connection tab to fix it. Null otherwise.
 */
export function ReconnectBanner({
  provider,
  status,
  signIn,
  manager,
}: {
  provider: string;
  status: SetupStatus;
  /** It connects through its own sign-in, so reconnecting is one trip there. */
  signIn: boolean;
  manager: boolean;
}) {
  if (!status.rejected || !status.account) return null;
  const { name } = providerInfo(provider);
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-run/40 bg-run/10 px-4 py-3 text-sm"
    >
      {/* On a phone the button drops under the text rather than squeezing it. */}
      <div className="flex min-w-64 flex-1 items-start gap-3">
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-run" />
        <div className="grid min-w-0 gap-0.5">
          <p className="font-medium">{name} stopped accepting its token</p>
          <p className="text-muted-foreground">
            {manager
              ? `Reconnect it so the Router can read ${name}'s usage and limits again.`
              : `An owner or admin needs to reconnect it so the Router can read ${name}'s usage and limits again.`}
          </p>
        </div>
      </div>
      {manager &&
        (signIn ? (
          <Button asChild size="sm" className="shrink-0">
            <a
              href={signInConnectUrl(
                status.account.provider,
                `${window.location.pathname}?view=connection`,
              )}
            >
              Reconnect {name}
            </a>
          </Button>
        ) : (
          <Button asChild size="sm" className="shrink-0">
            <Link to="/providers/$provider" params={{ provider }} search={{ view: "connection" }}>
              Paste a new token
            </Link>
          </Button>
        ))}
    </div>
  );
}

function Row({ title, detail, children }: { title: string; detail: string; children: ReactNode }) {
  return (
    <section className="grid gap-4 border-b py-6 first:pt-2 last:border-b-0 md:grid-cols-[14rem_1fr]">
      <div className="grid content-start gap-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        <p className="text-xs text-muted-foreground">{detail}</p>
      </div>
      <div className="grid min-w-0 content-start gap-3">{children}</div>
    </section>
  );
}

function ExternalButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild size="sm" variant="outline" className="w-fit">
      <a href={href} target="_blank" rel="noreferrer">
        {children}
        <ArrowUpRightIcon aria-hidden className="size-3.5" />
      </a>
    </Button>
  );
}

/** A step's caps, in words, or null when it has none. */
function limitsText(step: RunnerStep) {
  const parts = [
    "limit" in step && step.limit
      ? `up to ${step.limit.percent}% of ${step.key === "github" ? "included" : "free"} minutes`
      : null,
    "spendLimit" in step && step.spendLimit ? `up to $${step.spendLimit.usd} a month` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

export function ConnectionTab({
  provider,
  setup,
  ran,
  manager,
  organization,
  onConnection,
}: {
  provider: string;
  /** Undefined while it loads. */
  setup: ProviderSetup | undefined;
  ran: boolean;
  /** An owner or admin, who can connect and disconnect. */
  manager: boolean;
  /** The GitHub account this workspace is installed on. */
  organization: string | null;
  onConnection: (connection: ProviderConnection) => void;
}) {
  const info = providerInfo(provider);
  const { name } = info;
  if (!setup) return null;
  const status = setupStatus(setup, provider, ran);
  const connectUrl = providerPlans(provider)?.connectUrl;
  return (
    <div className="grid max-w-4xl">
      {provider !== "github" && (
        <Row title="GitHub App" detail={`Runs the jobs that ask for ${name}'s labels.`}>
          <p className="flex items-center gap-2 text-sm">
            <Mark done={status.app === true} />
            {status.app === true
              ? organization
                ? `Installed on ${organization}`
                : "Installed"
              : status.app === null
                ? "GitHub doesn't say whether it's installed on a personal account."
                : `Not installed on ${organization ?? "this account"}`}
          </p>
          {status.app !== true && info.setup && (
            <p className="text-sm text-muted-foreground">{info.setup}</p>
          )}
          {status.app !== true && connectUrl && (
            <ExternalButton href={connectUrl}>Set up {name}</ExternalButton>
          )}
        </Row>
      )}

      {status.account && (
        <Row
          title="Account"
          detail="What it actually billed, and its limits, instead of estimates."
        >
          <SectionBoundary>
            <AccountConnection
              first={status.account}
              manager={manager}
              organization={organization}
              signIn={(setup.signIn as string[]).includes(provider)}
              freeMinutes={
                isFreeMinutesProvider(provider) ? (setup.freeMinutes[provider] ?? null) : undefined
              }
              onChange={onConnection}
            />
          </SectionBoundary>
        </Row>
      )}

      {provider === "github" && (
        <Row title="Included minutes" detail="From your GitHub plan, this billing month.">
          <SectionBoundary>
            <IncludedMinutes heading={false} />
          </SectionBoundary>
        </Row>
      )}

      <Row title="Router" detail="Where it sits in your runner order, and its limits.">
        {status.steps.length === 0 ? (
          <p className="flex items-center gap-2 text-sm">
            <Mark done={false} />
            Not in your runner order, so the Router sends it no jobs.
          </p>
        ) : (
          <ul className="grid gap-1.5 text-sm">
            {status.steps.map(({ position, step }) => {
              const limits = limitsText(step);
              return (
                <li key={position} className="flex items-center gap-2">
                  <Mark done />
                  <span>
                    Step {position} of {setup.steps.length}
                    {limits && <span className="text-muted-foreground"> · {limits}</span>}
                    {step.skipped && <span className="text-muted-foreground"> · turned off</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <Link to="/router" className="w-fit text-sm text-go hover:text-go-hover">
          {status.steps.length ? "Edit in Router" : "Add it in Router"}
        </Link>
      </Row>
    </div>
  );
}
