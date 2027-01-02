// Prototype: the facts under a provider's name, and what its page shows before any job ran there.
import { BASE_BOOK, type CatalogRow, limitLines, providerPlans } from "@relayrunner/providers";
import { minuteText } from "@relayrunner/providers/runner-table";
import { Button } from "@/components/ui/button";
import type { Fact } from "@/features/provider/facts";
import type { Comparison } from "@/features/provider/machines";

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

/** The same facts, with the first way to connect as a button while nothing is connected. */
export function withConnectButton(
  facts: Fact[],
  provider: string,
  manager: boolean,
  onManage: () => void,
): Fact[] {
  const ways = facts.filter(({ key }) => ["subscription", "byok", "balance"].includes(key));
  const [first] = ways;
  if (!first || ways.some((fact) => fact.done)) return facts;
  const url = providerPlans(provider)?.connectUrl;
  const action =
    first.key === "subscription" && url ? (
      <Button asChild size="sm">
        <a href={url} target="_blank" rel="noreferrer">
          Connect
        </a>
      </Button>
    ) : (
      manager && (
        <Button size="sm" onClick={onManage}>
          Connect
        </Button>
      )
    );
  return facts.map((fact) => (fact === first ? { ...fact, action } : fact));
}
