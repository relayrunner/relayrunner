// PROTOTYPE, not for merging: three Providers pages built around what jobs can reach: the
// workspace's own accounts, the Balance pool, and the providers left to connect.
import {
  cellKey,
  minuteText,
  TABLE_PLATFORMS,
  TABLE_SIZES,
  type TablePlatform,
  type TableSize,
} from "@relayrunner/providers/runner-table";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, PlusIcon, WalletIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { ProviderMark } from "@/components/providers";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { MoreButton } from "@/features/provider/machines";
import type { ProviderSetup } from "@/features/provider/setup";
import { formatMicros, readSpend, type SpendRow } from "@/lib/balance";
import { balanceText } from "@/lib/usage-methods";
import { cn, count } from "@/lib/utils";
import {
  Connect,
  LINK,
  Name,
  PHONE,
  type ProtoVersion,
  providerRows,
  type Row,
  RouterStep,
  Section,
  TD,
  TH,
} from "./data";

export type { ProtoVersion };

type View = {
  own: Row[];
  pool: Row[];
  /** Neither connected nor in the pool. */
  rest: Row[];
  setup: ProviderSetup | undefined;
  /** In micro-dollars; null for members, who can't read it; undefined while Balance is off. */
  balance: number | null | undefined;
};

export function ProvidersProto({
  v,
  balance,
  ...from
}: {
  v: Exclude<ProtoVersion, "today">;
  balance: number | null | undefined;
  setup: ProviderSetup | undefined;
  installed: string[] | null;
  ranOn: ReadonlySet<string>;
  operator: boolean;
  modal: boolean;
}) {
  const pooled = balance !== undefined;
  const { data } = useQuery({
    queryKey: ["proto-spend"],
    queryFn: () => readSpend().catch(() => null),
    enabled: pooled,
  });
  const rows = providerRows({ ...from, spend: data?.rows, pooled });
  const jobs = (spend?: SpendRow) => spend?.jobs ?? 0;
  const view: View = {
    own: rows.filter((r) => r.own).toSorted((a, b) => jobs(b.ownSpend) - jobs(a.ownSpend)),
    pool: rows.filter((r) => r.pool).toSorted((a, b) => jobs(b.poolSpend) - jobs(a.poolSpend)),
    rest: rows.filter((r) => !r.own && !r.pool),
    setup: from.setup,
    balance,
  };
  const Page = { d: DirectionD, e: DirectionE, f: DirectionF }[v];
  return <Page {...view} />;
}

const spent = (rows: Row[]) => rows.reduce((n, r) => n + (r.poolSpend?.costMicros ?? 0), 0);
const NONE = <span className="text-muted-foreground">—</span>;
const jobsText = (spend?: SpendRow) => (spend ? count(spend.jobs) : NONE);
const spentText = (spend?: SpendRow) => (spend ? formatMicros(spend.costMicros) : NONE);

function AddFunds({ first }: { first: boolean }) {
  return first ? (
    <Button asChild size="sm">
      <Link to="/billing">Add funds</Link>
    </Button>
  ) : (
    <Link to="/billing" className={cn(LINK, "text-sm")}>
      Add funds
    </Link>
  );
}

function Logos({ rows }: { rows: Row[] }) {
  return (
    <span aria-hidden className="flex items-center gap-1">
      {rows.slice(0, 6).map((row) => (
        <ProviderMark key={row.id} provider={row.id} className="size-5 rounded" />
      ))}
      {rows.length > 6 && (
        <span className="ml-1 text-xs text-muted-foreground">+{rows.length - 6}</span>
      )}
    </span>
  );
}

// ─── The providers left to connect ─────────────────────────────────────────────────────────────

const MACHINES = TABLE_PLATFORMS.flatMap(({ id, label }) =>
  id === "macos"
    ? [{ value: "macos-2", label, platform: id as TablePlatform, size: 2 as TableSize }]
    : TABLE_SIZES.map((size) => ({
        value: `${id}-${size}`,
        label: `${label}, ${size} vCPU`,
        platform: id as TablePlatform,
        size,
      })),
);

function useMachine() {
  const [pick, setPick] = useState(MACHINES[0]!.value);
  const { platform, size } = MACHINES.find((m) => m.value === pick)!;
  const key = cellKey(platform, size);
  const select = (
    <Select value={pick} onValueChange={setPick}>
      <SelectTrigger size="sm" aria-label="Machine to price">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {MACHINES.map((m) => (
          <SelectItem key={m.value} value={m.value}>
            {m.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  return { key, select };
}

/** Cheapest first for one machine. One that doesn't sell it drops out; one with no list price stays. */
function Catalog({ rows, machine, first }: { rows: Row[]; machine: string; first?: number }) {
  const [more, setMore] = useState(false);
  const usd = (row: Row) => row.prices?.cells[machine]?.usd ?? Infinity;
  const sold = rows
    .filter((row) => !row.prices || row.prices.cells[machine])
    .toSorted((a, b) => Number(a.hidden) - Number(b.hidden) || usd(a) - usd(b));
  const shown = !first || more ? sold : sold.slice(0, first);
  return (
    <div>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b">
            <th className={TH}>Provider</th>
            <th className={TH}>Per minute</th>
            <th className={cn(TH, PHONE, "pl-12 text-left")}>Free</th>
            <th className={TH}>
              <span className="sr-only">Connect</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {shown.map((row) => {
            const cell = row.prices?.cells[machine];
            const free = row.prices ? row.prices.free : row.why;
            return (
              <tr key={row.id} className="border-b last:border-0">
                <td className={TD}>
                  <Name row={row} />
                </td>
                <td className={TD} title={cell?.label}>
                  {cell ? minuteText(cell.usd) : NONE}
                </td>
                <td className={cn(TD, PHONE, "pl-12 text-left text-muted-foreground")}>
                  {free === "None" ? "—" : free}
                </td>
                <td className={TD}>
                  <Connect row={row} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!!first && sold.length > first && (
        <MoreButton onClick={() => setMore(!more)}>
          {more ? "Show fewer" : `Show ${sold.length - first} more`}
        </MoreButton>
      )}
    </div>
  );
}

function CatalogSection({ title, rows }: { title: string; rows: Row[] }) {
  const { key, select } = useMachine();
  if (!rows.length) return null;
  return (
    <Section title={title} aside={select}>
      <Catalog rows={rows} machine={key} first={6} />
    </Section>
  );
}

// ─── D: your accounts, the Balance pool as one thing, then the rest ────────────────────────────

function DirectionD({ own, pool, rest, setup, balance }: View) {
  const funded = (balance ?? 0) > 0;
  return (
    <section>
      <PageHeader title="Providers" />
      <div className="grid gap-10">
        <Section title="Your accounts">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b">
                <th className={TH}>Provider</th>
                <th className={TH}>Jobs this month</th>
                <th className={cn(TH, PHONE, "w-36")}>Spent</th>
                <th className={cn(TH, PHONE, "w-40")}>Router</th>
              </tr>
            </thead>
            <tbody>
              {own.map((row) => (
                <tr key={row.id} className="border-b last:border-0">
                  <td className={TD}>
                    <Name row={row} />
                  </td>
                  <td className={TD}>{jobsText(row.ownSpend)}</td>
                  <td className={cn(TD, PHONE)}>{spentText(row.ownSpend)}</td>
                  <td className={cn(TD, PHONE)}>
                    <RouterStep of={row.id} setup={setup} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>

        {pool.length > 0 && (
          <Section
            title="On your balance"
            aside={
              <span className="text-sm">
                <RouterStep of="balance" setup={setup} />
              </span>
            }
          >
            <div className="rounded-xl border bg-card">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b px-4 py-3.5">
                <div className="flex items-baseline gap-3">
                  {balance !== null && balance !== undefined && (
                    <span className="text-xl font-semibold tabular-nums">
                      {balanceText(balance)}
                    </span>
                  )}
                  {spent(pool) > 0 && (
                    <span className="text-sm text-muted-foreground tabular-nums">
                      {formatMicros(spent(pool))} spent this month
                    </span>
                  )}
                </div>
                <AddFunds first={!funded} />
              </div>
              <ul className="grid gap-x-10 px-4 py-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {pool.map((row) => (
                  <li
                    key={row.id}
                    className={cn(
                      "flex items-center justify-between gap-3 py-2 text-sm",
                      !funded && balance !== null && "opacity-60",
                    )}
                  >
                    <Name row={row} />
                    <span className="text-muted-foreground tabular-nums">
                      {row.poolSpend ? `${count(row.poolSpend.jobs)} jobs` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </Section>
        )}

        <CatalogSection title="Not connected" rows={rest} />
      </div>
    </section>
  );
}

// ─── E: one list of what's ready, each provider once ───────────────────────────────────────────

function Paid({ children, icon }: { children: ReactNode; icon?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {icon && <WalletIcon aria-hidden className="size-3.5" />}
      {children}
    </span>
  );
}

function DirectionE({ own, pool, rest, balance }: View) {
  const funded = balance === null || (balance ?? 0) > 0;
  const all = [...own, ...pool.filter((r) => !r.own)];
  const ready = funded ? all : own;
  const locked = funded ? [] : pool.filter((r) => !r.own);
  const total = (row: Row, key: "jobs" | "costMicros") =>
    (row.ownSpend?.[key] ?? 0) + (row.poolSpend?.[key] ?? 0);
  return (
    <section>
      <PageHeader
        title="Providers"
        action={
          balance !== undefined &&
          balance !== null && (
            <span className="flex items-center gap-3 text-sm">
              <span className="inline-flex items-center gap-2 text-muted-foreground">
                <WalletIcon aria-hidden className="size-4" />
                <span className="text-foreground tabular-nums">{balanceText(balance)}</span>
              </span>
              {funded && <AddFunds first={false} />}
            </span>
          )
        }
      />
      <div className="grid gap-10">
        <Section title="Ready for jobs">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b">
                <th className={TH}>Provider</th>
                <th className={cn(TH, PHONE, "pl-12 text-left")}>Runs on</th>
                <th className={TH}>Jobs this month</th>
                <th className={cn(TH, "sm:w-36")}>Spent</th>
              </tr>
            </thead>
            <tbody>
              {ready
                .toSorted((a, b) => total(b, "jobs") - total(a, "jobs"))
                .map((row) => (
                  <tr key={row.id} className="border-b last:border-0">
                    <td className={TD}>
                      <Name row={row} />
                    </td>
                    <td className={cn(TD, PHONE, "pl-12 text-left text-muted-foreground")}>
                      <span className="inline-flex items-center gap-4">
                        {row.own && <Paid>Your account</Paid>}
                        {row.pool && funded && <Paid icon>Balance</Paid>}
                      </span>
                    </td>
                    <td className={TD}>{total(row, "jobs") ? count(total(row, "jobs")) : NONE}</td>
                    <td className={TD}>
                      {total(row, "costMicros") ? formatMicros(total(row, "costMicros")) : NONE}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </Section>
        {locked.length > 0 && (
          <Section title="Ready once you add funds" aside={<AddFunds first />}>
            <ul className="grid gap-x-10 border-t pt-1.5 sm:grid-cols-2 lg:grid-cols-3">
              {locked.map((row) => (
                <li key={row.id} className="py-2 text-sm">
                  <Name row={row} />
                </li>
              ))}
            </ul>
          </Section>
        )}
        <CatalogSection title="Connect to use" rows={rest} />
      </div>
    </section>
  );
}

// ─── F: the Router's own rows, with the rest behind a button ───────────────────────────────────

function DirectionF({ own, pool, rest, setup, balance }: View) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const { key, select } = useMachine();
  const funded = balance === null || (balance ?? 0) > 0;
  const poolJobs = pool.reduce((n, r) => n + (r.poolSpend?.jobs ?? 0), 0);
  const GRID =
    "grid items-center gap-4 px-4 grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_7rem_7rem_8rem] text-sm tabular-nums";
  const cells = (jobs: ReactNode, cost: ReactNode, step: ReactNode) => (
    <>
      <span className="text-right">{jobs}</span>
      <span className={cn("text-right", PHONE)}>{cost}</span>
      <span className={cn("text-right", PHONE)}>{step}</span>
    </>
  );
  return (
    <section>
      <PageHeader
        title="Providers"
        action={
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon aria-hidden />
            Connect a provider
          </Button>
        }
      />
      <div className="divide-y rounded-xl border bg-card">
        <div className={cn(GRID, "py-2.5 text-xs text-muted-foreground")}>
          <span>Provider</span>
          {cells("Jobs this month", "Spent", "Router")}
        </div>
        {pool.length > 0 && (
          <div>
            <div className={cn(GRID, "py-3.5")}>
              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setOpen(!open)}
                  className="flex items-center gap-3 font-medium"
                >
                  <span className="grid size-7 place-items-center rounded-md bg-muted">
                    <WalletIcon aria-hidden className="size-4" />
                  </span>
                  Balance
                  <ChevronDownIcon
                    aria-hidden
                    className={cn(
                      "size-4 text-muted-foreground transition-transform",
                      open && "rotate-180",
                    )}
                  />
                </button>
                {!open && (
                  <span className={cn(!funded && "opacity-50")}>
                    <Logos rows={pool} />
                  </span>
                )}
                {balance !== null && balance !== undefined && (
                  <span className="text-muted-foreground">{balanceText(balance)}</span>
                )}
                {balance !== null && <AddFunds first={!funded} />}
              </div>
              {cells(
                poolJobs ? count(poolJobs) : NONE,
                spent(pool) ? formatMicros(spent(pool)) : NONE,
                <RouterStep of="balance" setup={setup} />,
              )}
            </div>
            {open && (
              <ul className="divide-y border-t bg-muted/40">
                {pool.map((row) => (
                  <li key={row.id} className={cn(GRID, "py-2")}>
                    <Name row={row} className="pl-10" />
                    {cells(jobsText(row.poolSpend), spentText(row.poolSpend), null)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {own.map((row) => (
          <div key={row.id} className={cn(GRID, "py-3")}>
            <Name row={row} />
            {cells(
              jobsText(row.ownSpend),
              spentText(row.ownSpend),
              <RouterStep of={row.id} setup={setup} />,
            )}
          </div>
        ))}
      </div>
      <Sheet open={adding} onOpenChange={setAdding}>
        <SheetContent aria-describedby={undefined}>
          <div className="grid gap-4 p-6">
            <SheetTitle>Connect a provider</SheetTitle>
            {select}
            <Catalog rows={rest} machine={key} />
          </div>
        </SheetContent>
      </Sheet>
    </section>
  );
}
