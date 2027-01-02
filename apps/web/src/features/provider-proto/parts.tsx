// Prototype: the facts under a provider's name, and what its page shows before any job ran there.
import { BASE_BOOK, type CatalogRow, limitLines, providerPlans } from "@relayrunner/providers";
import { minuteText } from "@relayrunner/providers/runner-table";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { Fact } from "@/features/provider/facts";
import type { Comparison } from "@/features/provider/machines";
import { providerInfo } from "@/lib/provider-catalog";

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

const GITHUB_RATES: Record<string, (n: number) => string> = {
  linux: (n) => `linux-${n}-core`,
  arm: (n) => `linux-arm-${n}-core`,
  windows: (n) => `windows-${n}-core`,
};

/** Each listed machine's memory and GitHub's price for the same size, by the machine's key. */
export function comparisons(catalog: CatalogRow[]): Map<string, Comparison> {
  return new Map(
    catalog.flatMap((row) =>
      row.runners.map((r) => {
        const rate = r.size && GITHUB_RATES[row.platform]?.(r.size.vcpus);
        return [
          `${row.name}/${r.label}`,
          {
            memoryGb: r.size?.memoryGb ?? null,
            githubUsd: rate ? BASE_BOOK.usd("github", rate, Date.now()) : null,
          },
        ] as const;
      }),
    ),
  );
}

const waysIn = (facts: Fact[]) =>
  facts.filter(({ key }) => key === "subscription" || key === "byok" || key === "balance");

/** Nothing pays for it yet. RelayRunner's own account runs some, with nothing to connect. */
export const needsConnecting = (facts: Fact[]) => {
  const ways = waysIn(facts);
  return ways.length > 0 && !ways.some((fact) => fact.done);
};

/** The one thing to do next before jobs can run there: connect it, then put it in the Router. */
export function NextStep({
  provider,
  facts,
  manager,
  onManage,
}: {
  provider: string;
  facts: Fact[];
  manager: boolean;
  onManage: () => void;
}) {
  const { name, setup } = providerInfo(provider);
  const connectUrl = providerPlans(provider)?.connectUrl;
  const router = facts.find(({ key }) => key === "router");
  if (needsConnecting(facts)) {
    const buttons = waysIn(facts).flatMap(({ key }, i) => {
      const variant = i ? "outline" : "default";
      if (key === "subscription")
        return connectUrl ? (
          <Button key={key} asChild variant={variant}>
            <a href={connectUrl} target="_blank" rel="noreferrer">
              Connect
              <ArrowUpRightIcon aria-hidden />
            </a>
          </Button>
        ) : (
          []
        );
      if (!manager) return [];
      return key === "byok" ? (
        <Button key={key} variant={variant} onClick={onManage}>
          Add your key
        </Button>
      ) : (
        <Button key={key} asChild variant={variant}>
          <Link to="/billing">Add funds</Link>
        </Button>
      );
    });
    return (
      <StepCard title={`Connect ${name}`} text={setup}>
        {buttons}
      </StepCard>
    );
  }
  if (!router || router.done) return null;
  return (
    <StepCard title={`Add ${name} to your router`} text={router.value}>
      <Button asChild>
        <Link to="/router">Open Router</Link>
      </Button>
    </StepCard>
  );
}

function StepCard({
  title,
  text,
  children,
}: {
  title: string;
  text: string | null | undefined;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-wrap items-center gap-x-6 gap-y-4 rounded-xl border bg-card p-5">
      {/* On a phone the buttons drop under the text rather than squeezing it. */}
      <div className="grid min-w-60 flex-1 gap-1">
        <h2 className="font-semibold">{title}</h2>
        {text && <p className="text-sm text-muted-foreground">{text}</p>}
      </div>
      <div className="flex flex-wrap gap-2">{children}</div>
    </section>
  );
}
