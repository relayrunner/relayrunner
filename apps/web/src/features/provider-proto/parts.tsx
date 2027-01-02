// Prototype: the facts under a provider's name, its steps to start, its prices beside GitHub's.
import { BASE_BOOK, limitLines, providerPlans, type CatalogRow } from "@relayrunner/providers";
import { minuteText } from "@relayrunner/providers/runner-table";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, CheckIcon, CopyIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Fact } from "@/features/provider/facts";
import { Mark } from "@/features/provider/setup-chip";
import { providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";

const NAMES = {
  linux: "Linux",
  arm: "Arm",
  windows: "Windows",
  "windows-arm": "Windows Arm",
  macos: "macOS",
  gpu: "GPU",
};

/** What it costs, what's free, how much runs at once and on what. */
export function Highlights({ provider, catalog }: { provider: string; catalog: CatalogRow[] }) {
  const info = providerPlans(provider);
  const prices = catalog.flatMap((row) => row.runners.flatMap((r) => r.usd ?? []));
  const plan = info?.plans.find((p) => !p.trial);
  const free = plan?.feeUsd === 0 && plan.included;
  const atOnce = plan && limitLines(plan).find((line) => /at once/.test(line));
  const facts = [
    prices.length > 0 && `From ${minuteText(Math.min(...prices))} a minute`,
    free
      ? free.replace(/^([\d,]+)((?: \w+)?) min\b/, "$1 free$2 minutes")
      : !!plan?.feeUsd && `Plans from $${plan.feeUsd} a month`,
    atOnce,
    [...new Set(catalog.map((row) => NAMES[row.platform]))].join(", "),
  ].filter(Boolean);
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-ink-2">
      {facts.map((fact) => (
        <li key={String(fact)}>{fact}</li>
      ))}
    </ul>
  );
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={`Copy ${command}`}
      onClick={() => {
        void navigator.clipboard.writeText(command);
        setCopied(true);
      }}
      className="flex w-full items-center justify-between gap-2 rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs hover:bg-raised-2/50"
    >
      {command}
      {copied ? (
        <CheckIcon className="size-3.5" />
      ) : (
        <CopyIcon className="size-3.5 text-muted-foreground" />
      )}
    </button>
  );
}

/** Three short steps, down a side column or across the page. */
export function Start({
  provider,
  facts,
  manager,
  onManage,
  across = false,
}: {
  provider: string;
  facts: Fact[];
  manager: boolean;
  onManage: () => void;
  across?: boolean;
}) {
  const router = facts.find((fact) => fact.key === "router");
  if (!router) return null;
  const { name } = providerInfo(provider);
  const ways = facts.filter(({ key }) => ["subscription", "byok", "balance"].includes(key));
  const paid = ways.filter((fact) => fact.done);
  const connectUrl = providerPlans(provider)?.connectUrl;
  const steps: { title: string; done: boolean; body?: ReactNode }[] = [
    {
      title: paid.length ? "Connected" : `Connect ${name}`,
      done: paid.length > 0,
      body: paid.length ? (
        <span className="text-muted-foreground">{paid.map((f) => f.label).join(" and ")}</span>
      ) : ways.some((f) => f.key === "subscription") && connectUrl ? (
        <Button asChild size="sm" className="w-fit">
          <a href={connectUrl} target="_blank" rel="noreferrer">
            Connect
            <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </a>
        </Button>
      ) : (
        manager && (
          <Button size="sm" className="w-fit" onClick={onManage}>
            Connect
          </Button>
        )
      ),
    },
    {
      title: router.done ? "In your router" : "Add to your router",
      done: router.done,
      body: router.done ? (
        <span className="text-muted-foreground">{router.value}</span>
      ) : (
        <Button asChild size="sm" variant={paid.length ? "default" : "outline"} className="w-fit">
          <Link to="/router">Open Router</Link>
        </Button>
      ),
    },
    {
      title: "Route a job",
      done: false,
      body: <CopyCommand command="npx relayrunner init" />,
    },
  ];
  return (
    <ol
      className={cn(
        "grid divide-y rounded-xl border bg-card text-sm",
        across &&
          "@min-[52rem]/provider:grid-cols-3 @min-[52rem]/provider:divide-x @min-[52rem]/provider:divide-y-0",
      )}
    >
      {steps.map((step) => (
        <li key={step.title} className="flex min-w-0 gap-3 p-4">
          <span className="mt-0.5">
            <Mark done={step.done} />
          </span>
          <div className="grid min-w-0 flex-1 content-start gap-2.5">
            <span className="font-medium">{step.title}</span>
            {step.body}
          </div>
        </li>
      ))}
    </ol>
  );
}

const GITHUB_RATES: Record<string, (n: number) => string> = {
  linux: (n) => `linux-${n}-core`,
  arm: (n) => `linux-arm-${n}-core`,
  windows: (n) => `windows-${n}-core`,
};

/** Each system's sizes across, with GitHub's price for the same machine under it. */
export function PriceGrid({ catalog }: { catalog: CatalogRow[] }) {
  const github = (platform: string, vcpus: number) => {
    const rate = GITHUB_RATES[platform]?.(vcpus);
    return rate ? BASE_BOOK.usd("github", rate, Date.now()) : null;
  };
  return (
    <div className="grid gap-5">
      {catalog.map((row) => (
        <div key={row.name} className="grid gap-2">
          <h3 className="text-sm text-ink-2">{row.name}</h3>
          <ul className="grid grid-cols-2 gap-2 @min-[34rem]/provider:grid-cols-4">
            {row.runners.map((r) => {
              const theirs = r.size && github(row.platform, r.size.vcpus);
              return (
                <li
                  key={r.label}
                  title={r.label}
                  className="grid gap-0.5 rounded-lg border bg-card px-3.5 py-3 text-sm"
                >
                  <span>
                    {r.size ? `${r.size.vcpus} vCPU` : (r.name ?? r.label)}
                    {r.size?.memoryGb && (
                      <span className="text-muted-foreground"> · {r.size.memoryGb} GB</span>
                    )}
                  </span>
                  <span className="text-base font-semibold tabular-nums">
                    {r.usd ? minuteText(r.usd) : "—"}
                    <span className="text-xs font-normal text-muted-foreground"> / min</span>
                  </span>
                  <span className="min-h-4 text-xs text-muted-foreground tabular-nums">
                    {theirs ? `GitHub ${minuteText(theirs)}` : r.note}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

const fee = (usd: number | null | undefined) =>
  usd === null ? "Contact sales" : usd ? `$${usd.toLocaleString("en-US")}` : "No fee";

/** Every plan with what it includes and how much it runs at once. */
export function PlanCards({ provider }: { provider: string }) {
  const info = providerPlans(provider);
  if (!info?.plans.length) return null;
  return (
    <ul className="grid gap-2 @min-[34rem]/provider:grid-cols-3">
      {info.plans.map((plan) => (
        <li
          key={plan.name}
          className="grid content-start gap-2.5 rounded-lg border bg-card p-4 text-sm"
        >
          <span className="grid gap-0.5">
            <span className="text-ink-2">{plan.name}</span>
            <span className="text-base font-semibold tabular-nums">
              {fee(plan.feeUsd)}
              {!!plan.feeUsd && (
                <span className="text-xs font-normal text-muted-foreground"> / month</span>
              )}
            </span>
          </span>
          <ul className="grid gap-1 text-xs text-muted-foreground">
            {[
              ...new Set([
                plan.included.replace(/^None$/, "No usage included"),
                ...limitLines(plan, info.limitsLabel),
              ]),
            ].map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}
