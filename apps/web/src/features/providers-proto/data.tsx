// PROTOTYPE, not for merging: what the Providers page directions (?v=d|e|f) share.
import { isApiProvider, isSandboxProvider, providerPlans } from "@relayrunner/providers";
import { balanceStepProviders } from "@relayrunner/providers/catalog";
import {
  RUNNER_TABLE_ROWS,
  type RunnerTableRow,
  UNPRICED_TABLE_ROWS,
} from "@relayrunner/providers/runner-table";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ProviderMark } from "@/components/providers";
import { TrustSeal } from "@/components/provider-trust";
import { SetupChip } from "@/features/provider/connection";
import { type ProviderSetup, setupStatus } from "@/features/provider/setup";
import type { SpendRow } from "@/lib/balance";
import { catalogProviders, isKnownProvider, providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";

export type ProtoVersion = "d" | "e" | "f" | "today";

export type Row = {
  id: string;
  name: string;
  /** Only operators see it listed. */
  hidden: boolean;
  /** The workspace's own account there: its app is installed, or jobs ran on it. */
  own: boolean;
  /** In the Balance pool, so its jobs need no account. */
  pool: boolean;
  /** This month's jobs and spend on the workspace's own account, and from the balance. */
  ownSpend?: SpendRow;
  poolSpend?: SpendRow;
  prices?: RunnerTableRow;
  why?: string;
};

export function providerRows({
  setup,
  installed,
  ranOn,
  spend,
  operator,
  modal,
  pooled,
}: {
  setup: ProviderSetup | undefined;
  installed: string[] | null;
  /** Where jobs ran, for when there's no spend by method to read. */
  ranOn: ReadonlySet<string>;
  spend: SpendRow[] | undefined;
  operator: boolean;
  modal: boolean;
  /** Balance is on for the workspace. */
  pooled: boolean;
}): Row[] {
  const priced = new Map<string, RunnerTableRow>(
    RUNNER_TABLE_ROWS.filter((r) => Object.keys(r.cells).length).map((r) => [r.id, r]),
  );
  const why = new Map<string, string>([
    ...UNPRICED_TABLE_ROWS.map((r) => [r.id, r.why] as const),
    ...(modal ? [["modal", "Runs in your own Modal account"] as const] : []),
  ]);
  const pool = new Set(
    pooled
      ? balanceStepProviders(catalogProviders())
          .map((p) => p.id)
          .filter((id) => id !== "mock")
      : [],
  );
  const inRouter = new Set<string>(setup?.steps.map((s) => s.key));
  return [...new Set<string>([...priced.keys(), ...why.keys(), ...pool])]
    .filter(isKnownProvider)
    .map((id): Row => {
      const info = providerInfo(id);
      const ownSpend = spend?.find((s) => s.provider === id && s.method !== "balance");
      return {
        id,
        name: info.name,
        hidden: info.status !== "live",
        own:
          id === "github" ||
          !!installed?.includes(id) ||
          inRouter.has(id) ||
          (id === "modal" && !!setup?.modal?.connected) ||
          // Jobs the balance paid for don't make it the workspace's own account.
          (spend ? !!ownSpend : ranOn.has(id)),
        pool: pool.has(id),
        ownSpend,
        poolSpend: spend?.find((s) => s.provider === id && s.method === "balance"),
        prices: priced.get(id),
        why: why.get(id),
      };
    })
    .filter((row) => !row.hidden || row.own || row.pool || operator)
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

export const LINK = "text-go hover:text-go-hover";
export const TH =
  "py-2 pl-4 text-right whitespace-nowrap text-xs font-normal text-muted-foreground first:pl-0 first:text-left";
export const TD =
  "py-2.5 pl-4 text-right whitespace-nowrap tabular-nums first:pl-0 first:text-left";
export const PHONE = "max-sm:hidden";

export function Name({ row, className }: { row: Row; className?: string }) {
  return (
    <Link
      to="/providers/$provider"
      params={{ provider: row.id }}
      className={cn(
        "group inline-flex max-w-full min-w-0 items-center gap-3 align-middle",
        className,
      )}
    >
      <ProviderMark provider={row.id} className="size-7 shrink-0 rounded-md" />
      <span className="truncate font-medium group-hover:underline">{row.name}</span>
      <TrustSeal provider={providerInfo(row.id)} />
      {row.hidden && !row.own && !row.pool && (
        <span className="text-xs text-muted-foreground">Hidden</span>
      )}
    </Link>
  );
}

/** Where `key` sits in the Router: "Step 3", or a link that adds it. */
export function RouterStep({ of, setup }: { of: string; setup: ProviderSetup | undefined }) {
  if (!setup) return null;
  if (of !== "balance") {
    const status = setupStatus(setup, of, true);
    if (status.rejected) return <SetupChip provider={of} status={status} />;
  }
  const at = setup.steps.flatMap((step, i) => (step.key === of ? [i + 1] : []));
  if (!at.length)
    return (
      <Link to="/router" className={LINK}>
        Add to Router
      </Link>
    );
  return (
    <span className="text-muted-foreground">
      {at.length > 1 ? `Steps ${at.join(" and ")}` : `Step ${at[0]}`}
    </span>
  );
}

export function Connect({ row }: { row: Row }) {
  const url = providerPlans(row.id)?.connectUrl;
  if (url)
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className={cn(LINK, "inline-flex items-center gap-1")}
      >
        Connect
        <ArrowUpRightIcon aria-hidden className="size-3.5" />
        <span className="sr-only"> {row.name} (opens its site)</span>
      </a>
    );
  if (isSandboxProvider(row.id) && !isApiProvider(row.id))
    return (
      <Link
        to="/providers/$provider"
        params={{ provider: row.id }}
        search={{ view: "connection" }}
        className={LINK}
      >
        Connect
      </Link>
    );
  return null;
}

export function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid min-w-0 gap-3">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** The directions and today's page, to flip between, with or without money on the balance. */
export function Switcher({
  v,
  onPick,
  noFunds,
  onFunds,
}: {
  v: ProtoVersion;
  onPick: (v: ProtoVersion) => void;
  noFunds: boolean;
  onFunds: () => void;
}) {
  const pill = (on: boolean) =>
    cn("rounded-full px-3 py-1", on ? "bg-foreground text-background" : "text-muted-foreground");
  return (
    <div
      data-switcher
      className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 gap-1 rounded-full border bg-popover p-1 text-sm whitespace-nowrap shadow-lg"
    >
      {(["d", "e", "f", "today"] as const).map((id) => (
        <button
          key={id}
          type="button"
          aria-pressed={v === id}
          onClick={() => onPick(id)}
          className={pill(v === id)}
        >
          {id === "today" ? "Today" : id.toUpperCase()}
        </button>
      ))}
      <button type="button" aria-pressed={noFunds} onClick={onFunds} className={pill(noFunds)}>
        $0 balance
      </button>
    </div>
  );
}
