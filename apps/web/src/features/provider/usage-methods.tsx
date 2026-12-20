// A provider page's usage methods: each method Admin › Providers has on for the provider, in the
// order the Router tries them, with whether it's set up and the one step that sets it up. The
// subscription's row carries the provider's entry plan, which the Providers list keeps in a hover.
import type { UsageMethod } from "@relayrunner/providers/catalog";
import { isProviderId } from "@relayrunner/providers";
import { entryPlan } from "@relayrunner/providers/runner-table";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, CheckIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { providerInfo } from "@/lib/provider-catalog";
import { balanceQuery, balanceText, METHOD_LABELS, METHOD_ORDER } from "@/lib/usage-methods";
import { cn } from "@/lib/utils";

export function UsageMethods({
  provider,
  subscribed,
  keyConnected,
  connectUrl,
  manager,
}: {
  provider: string;
  /** Its GitHub App is on the workspace's org, or jobs already ran there. Null when unknown. */
  subscribed: boolean | null;
  keyConnected: boolean;
  connectUrl: string | undefined;
  /** Owners and admins: they read the balance and connect keys. */
  manager: boolean;
}) {
  const info = providerInfo(provider);
  const on = METHOD_ORDER.filter((m) => info.methods[m] === true);
  const { data: balance } = useQuery({
    ...balanceQuery,
    enabled: manager && on.includes("balance"),
  });
  if (!on.length) return null;
  const plan = isProviderId(provider) ? entryPlan(provider) : null;

  const row = (method: UsageMethod): RowProps => {
    switch (method) {
      case "subscription":
        return {
          set: subscribed === true,
          detail: plan ? [plan.plan, plan.includes, plan.trial].filter(Boolean).join(" · ") : null,
          action:
            subscribed === true ? (
              <SetUpMark text="Connected" />
            ) : connectUrl ? (
              <Button asChild size="sm" variant="outline">
                <a href={connectUrl} target="_blank" rel="noreferrer">
                  Connect
                  <ArrowUpRightIcon aria-hidden className="size-3.5" />
                </a>
              </Button>
            ) : null,
        };
      case "byok":
        return {
          set: keyConnected,
          detail: `Your ${info.name} account, billed by ${info.name}`,
          action: keyConnected ? (
            <SetUpMark text="Connected" />
          ) : manager ? (
            <Button asChild size="sm" variant="outline">
              <Link to="." search={{ view: "connection" }}>
                Add key
              </Link>
            </Button>
          ) : null,
        };
      case "balance": {
        const funded = (balance?.balanceMicros ?? 0) > 0;
        return {
          set: funded,
          detail: balance ? `${balanceText(balance.balanceMicros)} in your balance` : null,
          action: balance ? (
            <Button asChild size="sm" variant={funded ? "ghost" : "outline"}>
              <Link to="/billing">Add funds</Link>
            </Button>
          ) : null,
        };
      }
    }
  };

  return (
    <div className="grid max-w-3xl gap-3">
      <h2 className="font-semibold">Usage methods</h2>
      <ul className="divide-y rounded-xl border bg-card">
        {on.map((method) => (
          <MethodRow key={method} method={method} {...row(method)} />
        ))}
      </ul>
    </div>
  );
}

type RowProps = { set: boolean; detail: string | null; action: ReactNode };

function MethodRow({ method, set, detail, action }: RowProps & { method: UsageMethod }) {
  const { label, icon: Icon } = METHOD_LABELS[method];
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      <div className="flex min-w-0 items-center gap-3">
        <Icon
          aria-hidden
          className={cn("size-4 shrink-0", set ? "text-foreground" : "text-muted-foreground/60")}
        />
        <div className="grid min-w-0">
          <span className={cn("text-sm font-medium", !set && "text-muted-foreground")}>
            {label}
            <span className="sr-only">{set ? " (set up)" : " (not set up)"}</span>
          </span>
          {detail && <span className="truncate text-xs text-muted-foreground">{detail}</span>}
        </div>
      </div>
      {action}
    </li>
  );
}

function SetUpMark({ text }: { text: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
      <CheckIcon aria-hidden className="size-3.5" />
      {text}
    </span>
  );
}
