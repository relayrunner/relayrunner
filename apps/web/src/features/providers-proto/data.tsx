// PROTOTYPE, not for merging: what the three Providers page directions (?v=a|b|c) share.
import { isApiProvider, isSandboxProvider, providerPlans } from "@relayrunner/providers";
import {
  RUNNER_TABLE_ROWS,
  type RunnerTableRow,
  UNPRICED_TABLE_ROWS,
} from "@relayrunner/providers/runner-table";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, WalletIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ProviderMark } from "@/components/providers";
import { TrustSeal } from "@/components/provider-trust";
import { SetupChip } from "@/features/provider/connection";
import { type ProviderSetup, setupStatus } from "@/features/provider/setup";
import { isKnownProvider, providerInfo } from "@/lib/provider-catalog";
import { providerColors } from "@/lib/provider-colors";
import type { ProvidersOverview, ProviderSummary } from "@/lib/providers";
import { cn } from "@/lib/utils";

export type Row = {
  id: string;
  name: string;
  hidden: boolean;
  /** Its list prices by platform and size, when it sells priced runners. */
  prices?: RunnerTableRow;
  /** Why it has none. */
  why?: string;
  /** Its jobs in the range. */
  usage?: ProviderSummary;
  /** RelayRunner can run jobs there from the workspace's balance. */
  balance: boolean;
};

export type View = {
  overview: ProvidersOverview & { from: number };
  yours: Row[];
  others: Row[];
  colors: Map<string, string>;
  setup: ProviderSetup | undefined;
  rangePicker: ReactNode;
};

/** Yours (jobs ran there, it's in the Router, or its app is installed) and the rest. */
export function splitProviders({
  overview,
  connected,
  setup,
  operator,
  modal,
  balance,
}: {
  overview: ProvidersOverview;
  connected: ReadonlySet<string>;
  setup: ProviderSetup | undefined;
  operator: boolean;
  modal: boolean;
  balance: boolean;
}) {
  const usage = new Map(overview.providers.map((p) => [p.provider, p]));
  const inRouter = new Set<string>(setup?.steps.map((s) => s.key));
  const source: { id: string; prices?: RunnerTableRow; why?: string }[] = [
    ...RUNNER_TABLE_ROWS.filter((r) => Object.keys(r.cells).length).map((prices) => ({
      id: prices.id,
      prices,
    })),
    ...UNPRICED_TABLE_ROWS,
    ...(modal ? [{ id: "modal", why: "Runs in your own Modal account" }] : []),
  ];
  const rows = source
    .filter(({ id }) => isKnownProvider(id) && (operator || providerInfo(id).status === "live"))
    .map((row): Row => {
      const info = providerInfo(row.id);
      return {
        ...row,
        name: info.name,
        hidden: info.status !== "live",
        usage: usage.get(row.id),
        balance: balance && info.methods.balance === true,
      };
    });
  const mine = (r: Row) =>
    r.id === "github" || !!r.usage || inRouter.has(r.id) || connected.has(r.id);
  const minutesOf = (r: Row) => r.usage?.billedMinutes ?? 0;
  return {
    yours: rows
      .filter(mine)
      .toSorted((a, b) => minutesOf(b) - minutesOf(a) || a.name.localeCompare(b.name)),
    // The ones only operators see go last.
    others: rows
      .filter((r) => !mine(r))
      .toSorted((a, b) => Number(a.hidden) - Number(b.hidden) || a.name.localeCompare(b.name)),
    colors: providerColors(
      overview.providers
        .toSorted((a, b) => b.billedMinutes - a.billedMinutes)
        .map((p) => p.provider),
    ),
  };
}

export const LINK = "text-go hover:text-go-hover";
export const TH =
  "py-2 pl-4 text-right whitespace-nowrap text-xs font-normal text-muted-foreground first:pl-0 first:text-left";
export const TD =
  "py-2.5 pl-4 text-right whitespace-nowrap tabular-nums first:pl-0 first:text-left";
export const PHONE = "max-sm:hidden";

export function Name({ row, small }: { row: Row; small?: boolean }) {
  return (
    <Link
      to="/providers/$provider"
      params={{ provider: row.id }}
      className="group inline-flex max-w-full min-w-0 items-center gap-3 align-middle"
    >
      <ProviderMark
        provider={row.id}
        className={cn("shrink-0 rounded-md", small ? "size-6" : "size-7")}
      />
      <span className="truncate font-medium group-hover:underline">{row.name}</span>
      <TrustSeal provider={providerInfo(row.id)} />
      {row.hidden && <span className="text-xs text-muted-foreground">Hidden</span>}
    </Link>
  );
}

/** Its place in the Router, or the one thing to fix first. */
export function RouterCell({ row, setup }: { row: Row; setup: ProviderSetup | undefined }) {
  if (!setup) return null;
  const status = setupStatus(setup, row.id, !!row.usage);
  if (status.rejected) return <SetupChip provider={row.id} status={status} />;
  const at = status.steps.map((s) => s.position);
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

export function BalanceMark() {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-muted-foreground"
      title="Runs on your balance"
    >
      <WalletIcon aria-hidden className="size-3.5" />
      Balance
    </span>
  );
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

/** Today's page and the three directions, to flip between. */
export function Switcher({ v, onPick }: { v: string; onPick: (v: string) => void }) {
  return (
    <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 gap-1 rounded-full border bg-popover p-1 text-sm shadow-lg">
      {["a", "b", "c", "today"].map((id) => (
        <button
          key={id}
          type="button"
          aria-pressed={v === id}
          onClick={() => onPick(id)}
          className={cn(
            "rounded-full px-3 py-1",
            v === id ? "bg-foreground text-background" : "text-muted-foreground",
          )}
        >
          {id === "today" ? "Today" : id.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
