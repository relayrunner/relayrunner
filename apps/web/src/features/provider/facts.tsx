// How a provider is set up, in short, for its page's right rail: each way to pay for it, its
// account link and its place in the Router, with the one step that sets up what isn't.
import { isApiProvider, providerPlans } from "@relayrunner/providers";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { providerInfo } from "@/lib/provider-catalog";
import { loadPage } from "@/lib/query";
import { balanceQuery, balanceText, METHOD_LABELS, METHOD_ORDER } from "@/lib/usage-methods";
import { useFlag } from "@/lib/use-flag";
import { limitsText } from "./connection";
import { Mark } from "./setup-chip";
import { loadSetupApps, SETUP_FRESH_MS, type SetupStatus } from "./setup";

export type Fact = {
  key: "subscription" | "byok" | "balance" | "account" | "router";
  label: string;
  value: string;
  done: boolean;
  /** GitHub can't say, as with the apps a personal account has. */
  unknown?: boolean;
  action?: ReactNode;
};

const LINK = "text-go hover:text-go-hover";

function routerText({ steps }: SetupStatus, total: number) {
  const [first, ...others] = steps;
  if (!first) return "Not in your runner order";
  if (others.length)
    return `Steps ${steps.map(({ position }) => position).join(" and ")} of ${total}`;
  const extra = first.step.skipped ? "turned off" : limitsText(first.step);
  return `Step ${first.position} of ${total}${extra ? `, ${extra}` : ""}`;
}

/** Whether its page reads the workspace balance: an owner or admin, where the balance pays for it. */
const showsBalance = (provider: string, manager: boolean) =>
  manager && providerInfo(provider).methods.balance === true;

/**
 * For the page's loader: what the Set up steps show that the rest of the page doesn't wait for, the
 * installed apps and the balance. `balance`: whether this person can read the balance here.
 */
export const loadSetupFacts = (workspaceId: string, provider: string, balance: boolean) =>
  Promise.all([
    loadSetupApps(workspaceId),
    showsBalance(provider, balance) && loadPage(balanceQuery),
  ]);

/** Empty until the setup loads. */
export function useFacts({
  provider,
  status,
  stepCount,
  keyConnected,
  manager,
  onManage,
}: {
  provider: string;
  status: SetupStatus | undefined;
  /** How many steps the workspace's runner order has. */
  stepCount: number;
  keyConnected: boolean;
  /** An owner or admin: they read the balance and connect things. */
  manager: boolean;
  onManage: () => void;
}): Fact[] {
  const { methods } = providerInfo(provider);
  // Without the flag a provider has one way in: its GitHub App, or a sandbox provider's token.
  const methodsOn = useFlag("provider-api");
  const on = METHOD_ORDER.filter((m) =>
    methodsOn
      ? methods[m] === true
      : m === (status?.sandbox ? "byok" : "subscription") &&
        provider !== "github" &&
        !isApiProvider(provider),
  );
  const { data: balance } = useQuery({
    ...balanceQuery,
    enabled: methodsOn && showsBalance(provider, manager),
    // The loader just read it, where the page leads with how to start.
    staleTime: SETUP_FRESH_MS,
  });
  if (!status) return [];
  const connectUrl = providerPlans(provider)?.connectUrl;
  const manage = (text: string) =>
    manager && (
      <button type="button" className={LINK} onClick={onManage}>
        {text}
      </button>
    );
  const facts = on.map((key): Fact => {
    const { label } = METHOD_LABELS[key];
    if (key === "subscription")
      return {
        key,
        label: methodsOn ? label : "GitHub App",
        done: status.app === true,
        unknown: status.app === null,
        value: status.app ? "Connected" : status.app === null ? "Unknown" : "Not connected",
        action: !status.app && connectUrl && (
          <a href={connectUrl} target="_blank" rel="noreferrer" className={LINK}>
            Connect
          </a>
        ),
      };
    if (key === "byok")
      return {
        key,
        label,
        done: keyConnected,
        value: keyConnected ? "Connected" : "No key",
        action: !keyConnected && manage("Add key"),
      };
    const funded = (balance?.balanceMicros ?? 0) > 0;
    return {
      key,
      label,
      done: funded,
      value: balance ? balanceText(balance.balanceMicros) : "—",
      action: balance && !funded && (
        <Link to="/billing" className={LINK}>
          Add funds
        </Link>
      ),
    };
  });
  const { account, rejected, steps } = status;
  if (account)
    facts.push({
      key: "account",
      label: "Account",
      done: account.connected && !rejected,
      value: rejected ? "Token rejected" : account.connected ? "Connected" : "Not connected",
      action: rejected ? manage("Reconnect") : !account.connected && manage("Connect"),
    });
  facts.push({
    key: "router",
    label: "Router",
    done: steps.length > 0,
    value: routerText(status, stepCount),
    action: !steps.length && (
      <Link to="/router" className={LINK}>
        Add
      </Link>
    ),
  });
  return facts;
}

/** The facts as a list, with the panel that has the rest. */
export function ConnectionFacts({ facts, onManage }: { facts: Fact[]; onManage: () => void }) {
  return (
    <div className="grid gap-3">
      <div className="flex h-8 items-center justify-between">
        <h2 className="font-semibold">Connection</h2>
        <Button size="xs" variant="ghost" onClick={onManage}>
          Manage
        </Button>
      </div>
      <ul className="grid gap-3">
        {facts.map((fact) => (
          <li key={fact.key} className="flex items-start gap-2.5">
            <span className="mt-0.5">
              <Mark done={fact.done} />
            </span>
            <span className="grid min-w-0 flex-1">
              <span>
                {fact.label}
                <span className="sr-only">{fact.done ? " (set up)" : " (not set up)"}</span>
              </span>
              <span className="text-muted-foreground">{fact.value}</span>
            </span>
            {fact.action}
          </li>
        ))}
      </ul>
    </div>
  );
}
