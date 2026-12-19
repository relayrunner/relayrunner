// PROTOTYPE ONLY (branch, no PR): directions for the three ways to use a provider: your own
// subscription (its GitHub App), your own API key (through our adapter), or your RelayRunner balance
// (our reseller key). Sample data throughout. /proto-ways?v=1..5&page=index|provider|blacksmith|router
import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleDashedIcon,
  GripVerticalIcon,
  KeyRoundIcon,
  PlugIcon,
  WalletIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/page-header";
import { ProviderMark } from "@/components/providers";
import { TrustSeal } from "@/components/provider-trust";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";

type V = "1" | "2" | "3" | "4" | "5";
type Page = "index" | "provider" | "blacksmith" | "router";
type Search = { v: V; page: Page };

export const Route = createFileRoute("/_authed/_workspace/proto-ways")({
  validateSearch: (s: Record<string, unknown>): Search => ({
    v: (["1", "2", "3", "4", "5"].includes(String(s.v)) ? String(s.v) : "1") as V,
    page: (["provider", "blacksmith", "router"].includes(String(s.page))
      ? String(s.page)
      : "index") as Page,
  }),
  component: Proto,
});

// ---- the three ways -----------------------------------------------------------------------------

type Way = "sub" | "key" | "bal";
const WAYS: Way[] = ["sub", "key", "bal"];
const WAY: Record<
  Way,
  { name: string; short: string; icon: typeof PlugIcon; billed: string; needs: string; act: string }
> = {
  sub: {
    name: "Your subscription",
    short: "Subscription",
    icon: PlugIcon,
    billed: "Billed by the provider",
    needs: "An account and its GitHub App",
    act: "Install GitHub App",
  },
  key: {
    name: "Your API key",
    short: "Your key",
    icon: KeyRoundIcon,
    billed: "Billed by the provider",
    needs: "An API key from the provider",
    act: "Add key",
  },
  bal: {
    name: "RelayRunner balance",
    short: "Balance",
    icon: WalletIcon,
    billed: "Paid from your balance",
    needs: "Nothing else",
    act: "Use balance",
  },
};

type Row = {
  id: string;
  label: string;
  min: string;
  /** Ways the provider offers. */
  offers: Way[];
  /** Ways this workspace has set up (balance counts once it's above $0). */
  set: Way[];
};

// Sample: which provider offers which way is made up for the prototype.
const ROWS: Row[] = [
  {
    id: "blacksmith",
    label: "blacksmith-2vcpu-ubuntu-2404",
    min: "$0.004",
    offers: ["sub"],
    set: ["sub"],
  },
  { id: "boat", label: "boat-small", min: "$0.00175", offers: ["sub", "bal"], set: ["sub", "bal"] },
  { id: "celesto", label: "celesto-standard", min: "$0.0005", offers: ["bal"], set: ["bal"] },
  { id: "depot", label: "depot-ubuntu-24.04", min: "$0.006", offers: ["sub"], set: ["sub"] },
  {
    id: "groundbox",
    label: "groundbox-2vcpu",
    min: "$0.003",
    offers: ["sub", "key", "bal"],
    set: ["bal"],
  },
  {
    id: "instabox",
    label: "instabox-small",
    min: "$0.00028",
    offers: ["sub", "key", "bal"],
    set: ["key", "bal"],
  },
  { id: "luxor", label: "luxor-2vcpu", min: "$0.003", offers: ["sub"], set: [] },
  { id: "modal", label: "2 vCPU sandbox", min: "$0.0047", offers: ["key", "bal"], set: ["bal"] },
  { id: "ubicloud", label: "ubicloud-standard-2", min: "$0.002", offers: ["sub"], set: [] },
  { id: "warpbuild", label: "warp-ubuntu-latest-x64-2x", min: "$0.004", offers: ["sub"], set: [] },
];
const BALANCE = "$42.10";
const ready = (r: Row) => r.set.length > 0;
/** The order the Router spends them in: what you already pay for first. */
const inOrder = (ways: Way[]) => WAYS.filter((w) => ways.includes(w));

function Proto() {
  const { v, page } = Route.useSearch();
  if (page === "router") return <RouterPage />;
  if (page === "provider" || page === "blacksmith")
    return <ProviderPage v={v} id={page === "blacksmith" ? "blacksmith" : "groundbox"} />;
  return (
    <section>
      <PageHeader title="Providers" />
      <div className="grid gap-8">
        {v === "1" && <Index1 />}
        {v === "2" && <Index2 />}
        {v === "3" && <Index3 />}
        {v === "4" && <Index4 />}
        {v === "5" && <Index5 />}
      </div>
    </section>
  );
}

// ---- shared bits -------------------------------------------------------------------------------

const CHIP =
  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap";
const GREEN = "text-emerald-600 dark:text-emerald-400";

function Name({ id, label }: { id: string; label?: string }) {
  const info = providerInfo(id);
  return (
    <span className="flex min-w-0 items-center gap-3">
      <ProviderMark provider={id} className="size-7 shrink-0 rounded-md" />
      <span className="grid min-w-0 leading-tight">
        <span className="flex items-center gap-1.5">
          <span className="font-medium">{info.name}</span>
          <TrustSeal provider={info} />
        </span>
        {label && <code className="truncate font-mono text-xs text-muted-foreground">{label}</code>}
      </span>
    </span>
  );
}

function Group({ title, cols, children }: { title: ReactNode; cols: number; children: ReactNode }) {
  return (
    <>
      <TableRow className="bg-muted/40 hover:bg-muted/40">
        <TableCell colSpan={cols} className="py-2 text-xs font-medium text-muted-foreground">
          {title}
        </TableCell>
      </TableRow>
      {children}
    </>
  );
}

const Price = ({ r }: { r: Row }) => (
  <TableCell className="text-right font-mono text-[13px] whitespace-nowrap">{r.min}</TableCell>
);

function WayIcon({ way, className }: { way: Way; className?: string }) {
  const Icon = WAY[way].icon;
  return <Icon aria-hidden className={cn("size-4 shrink-0", className)} />;
}

function Balance() {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
      <WalletIcon aria-hidden className="size-4" />
      Balance
      <span className="font-mono text-foreground tabular-nums">{BALANCE}</span>
    </span>
  );
}

function ReadyChip({ children = "Ready" }: { children?: ReactNode }) {
  return (
    <span className={cn(CHIP, "text-foreground")}>
      <CheckIcon aria-hidden className={cn("size-3.5", GREEN)} />
      {children}
    </span>
  );
}

function NotSetUpChip() {
  return (
    <span className={cn(CHIP, "border-dashed text-muted-foreground")}>
      <CircleDashedIcon aria-hidden className="size-3.5" />
      Not set up
    </span>
  );
}

function WayButton({
  way,
  size = "sm",
  primary,
}: {
  way: Way;
  size?: "sm" | "default";
  primary?: boolean;
}) {
  return (
    <Button size={size} variant={primary ? "default" : "outline"}>
      {WAY[way].act}
      {way === "sub" && <ArrowUpRightIcon aria-hidden />}
    </Button>
  );
}

function TableShell({
  cols,
  head,
  children,
}: {
  cols: string[];
  head: ReactNode;
  children: ReactNode;
}) {
  return (
    <Table className="table-fixed tabular-nums">
      <colgroup>
        {cols.map((c, i) => (
          <col key={i} className={c} />
        ))}
      </colgroup>
      <TableHeader>
        <TableRow>{head}</TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  );
}

// ---- 1: Ways as three chips per row ------------------------------------------------------------
// Each row shows the ways its provider offers as chips: solid when set up, dashed when you could.
// A way the provider doesn't offer has no chip at all.

function WayChip({ way, on }: { way: Way; on: boolean }) {
  return (
    <span
      className={cn(
        CHIP,
        "gap-1",
        on
          ? "border-emerald-500/40 bg-emerald-500/10 text-foreground"
          : "border-dashed text-muted-foreground",
      )}
    >
      <WayIcon way={way} className={cn("size-3.5", on && GREEN)} />
      {WAY[way].short}
    </span>
  );
}

function Index1() {
  const rows = (list: Row[]) =>
    list.map((r) => (
      <TableRow key={r.id}>
        <TableCell className="py-3">
          <Name id={r.id} label={r.label} />
        </TableCell>
        <Price r={r} />
        <TableCell className="pl-10">
          <span className="flex flex-wrap gap-1.5">
            {inOrder(r.offers).map((w) => (
              <WayChip key={w} way={w} on={r.set.includes(w)} />
            ))}
          </span>
        </TableCell>
        <TableCell className="text-right">
          {ready(r) ? <ReadyChip /> : <WayButton way="sub" />}
        </TableCell>
      </TableRow>
    ));
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner clouds</h2>
        <Balance />
      </div>
      <TableShell
        cols={["w-[30%]", "w-[10%]", "w-[42%]", "w-[18%]"]}
        head={
          <>
            <TableHead>Provider</TableHead>
            <TableHead className="text-right">Per minute</TableHead>
            <TableHead className="pl-10">Ways to use it</TableHead>
            <TableHead />
          </>
        }
      >
        <Group title="Ready" cols={4}>
          {rows(ROWS.filter(ready))}
        </Group>
        <Group title="Not set up" cols={4}>
          {rows(ROWS.filter((r) => !ready(r)))}
        </Group>
      </TableShell>
    </div>
  );
}

// ---- 2: "Runs on" + one Set up menu -----------------------------------------------------------
// One column says what a ready provider runs on. Everything else is behind one Set up menu that
// lists only the ways that provider offers.

function SetUpMenu({ r, open }: { r: Row; open?: boolean }) {
  const left = inOrder(r.offers).filter((w) => !r.set.includes(w));
  if (left.length === 0) return null;
  return (
    <span className="relative inline-block">
      <Button size="sm" variant={ready(r) ? "ghost" : "outline"}>
        {ready(r) ? "Add a way" : "Set up"}
        <ChevronDownIcon aria-hidden />
      </Button>
      {open && (
        <span className="absolute top-full right-0 z-10 mt-1 grid w-64 rounded-lg border bg-popover p-1 text-left shadow-lg">
          {left.map((w) => (
            <span
              key={w}
              className="flex items-start gap-2.5 rounded-md px-2.5 py-2 hover:bg-muted"
            >
              <WayIcon way={w} className="mt-0.5 text-muted-foreground" />
              <span className="grid leading-tight">
                <span className="text-sm font-medium">{WAY[w].name}</span>
                <span className="text-xs text-muted-foreground">{WAY[w].billed}</span>
              </span>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

function Index2() {
  const rows = (list: Row[]) =>
    list.map((r) => (
      <TableRow key={r.id}>
        <TableCell className="py-3">
          <Name id={r.id} label={r.label} />
        </TableCell>
        <Price r={r} />
        <TableCell className="pl-10">
          {ready(r) ? (
            <span className="flex items-center gap-1.5 text-sm">
              {inOrder(r.set).map((w, i) => (
                <span key={w} className="inline-flex items-center gap-1.5">
                  {i > 0 && <span className="text-muted-foreground">then</span>}
                  <WayIcon way={w} className={GREEN} />
                  {WAY[w].short}
                </span>
              ))}
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">
              {inOrder(r.offers)
                .map((w) => WAY[w].short)
                .join(" or ")}
            </span>
          )}
        </TableCell>
        <TableCell className="text-right">
          <SetUpMenu r={r} open={r.id === "groundbox"} />
        </TableCell>
      </TableRow>
    ));
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner clouds</h2>
        <Balance />
      </div>
      <TableShell
        cols={["w-[30%]", "w-[10%]", "w-[42%]", "w-[18%]"]}
        head={
          <>
            <TableHead>Provider</TableHead>
            <TableHead className="text-right">Per minute</TableHead>
            <TableHead className="pl-10">Runs on</TableHead>
            <TableHead />
          </>
        }
      >
        <Group title="Ready" cols={4}>
          {rows(ROWS.filter(ready))}
        </Group>
        <Group title="Not set up" cols={4}>
          {rows(ROWS.filter((r) => !ready(r)))}
        </Group>
      </TableShell>
    </div>
  );
}

// ---- 3: Filter by way ------------------------------------------------------------------------
// A row of filters names the three ways with counts. The table is one list; each row's last cell
// says how it's paid, in the order the Router spends them.

function Index3() {
  const count = (w: Way) => ROWS.filter((r) => r.offers.includes(w)).length;
  const seg = (label: ReactNode, on = false) => (
    <span
      className={cn(
        "inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm",
        on ? "bg-muted font-medium" : "text-muted-foreground",
      )}
    >
      {label}
    </span>
  );
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner clouds</h2>
        <Balance />
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {seg(
          <>
            All <span className="text-muted-foreground">{ROWS.length}</span>
          </>,
          true,
        )}
        {WAYS.map((w) =>
          seg(
            <>
              <WayIcon way={w} />
              {WAY[w].short}
              <span className="text-muted-foreground">{count(w)}</span>
            </>,
          ),
        )}
      </div>
      <TableShell
        cols={["w-[30%]", "w-[10%]", "w-[42%]", "w-[18%]"]}
        head={
          <>
            <TableHead>Provider</TableHead>
            <TableHead className="text-right">Per minute</TableHead>
            <TableHead className="pl-10">Paid with</TableHead>
            <TableHead />
          </>
        }
      >
        {ROWS.map((r) => (
          <TableRow key={r.id}>
            <TableCell className="py-3">
              <Name id={r.id} label={r.label} />
            </TableCell>
            <Price r={r} />
            <TableCell className="pl-10">
              <span className="flex items-center gap-3 text-sm">
                {inOrder(r.offers).map((w) => (
                  <span
                    key={w}
                    className={cn(
                      "inline-flex items-center gap-1.5",
                      r.set.includes(w) ? "text-foreground" : "text-muted-foreground/60",
                    )}
                    title={
                      r.set.includes(w) ? `${WAY[w].name}: set up` : `${WAY[w].name}: not set up`
                    }
                  >
                    <WayIcon way={w} className={r.set.includes(w) ? GREEN : undefined} />
                    {WAY[w].short}
                  </span>
                ))}
              </span>
            </TableCell>
            <TableCell className="text-right">
              {ready(r) ? <ReadyChip /> : <NotSetUpChip />}
            </TableCell>
          </TableRow>
        ))}
      </TableShell>
    </div>
  );
}

// ---- 4: Three tiles on top -------------------------------------------------------------------
// The three ways get a tile each above the table: what you have set up, and the one step to add
// more. Rows carry a small icon trio.

function Tile({
  way,
  value,
  sub,
  action,
}: {
  way: Way;
  value: string;
  sub: string;
  action: ReactNode;
}) {
  return (
    <div className="grid content-between gap-4 rounded-xl border bg-card p-4">
      <div className="grid gap-1">
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          <WayIcon way={way} />
          {WAY[way].name}
        </span>
        <span className="text-2xl font-semibold tabular-nums">{value}</span>
        <span className="text-sm text-muted-foreground">{sub}</span>
      </div>
      <div>{action}</div>
    </div>
  );
}

function Trio({ r }: { r: Row }) {
  return (
    <span className="inline-flex items-center gap-2">
      {WAYS.map((w) => (
        <span
          key={w}
          title={WAY[w].name}
          className={cn(
            "flex size-7 items-center justify-center rounded-md border",
            !r.offers.includes(w) && "border-transparent opacity-0",
            r.offers.includes(w) && !r.set.includes(w) && "border-dashed text-muted-foreground",
            r.set.includes(w) && "border-emerald-500/40 bg-emerald-500/10",
          )}
        >
          <WayIcon way={w} className={cn("size-3.5", r.set.includes(w) && GREEN)} />
        </span>
      ))}
    </span>
  );
}

function Index4() {
  const has = (w: Way) => ROWS.filter((r) => r.set.includes(w)).length;
  const offered = (w: Way) => ROWS.filter((r) => r.offers.includes(w)).length;
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-3">
        <Tile
          way="sub"
          value={`${has("sub")} connected`}
          sub={`${offered("sub")} providers sell subscriptions`}
          action={
            <Button size="sm" variant="outline">
              Connect a subscription
            </Button>
          }
        />
        <Tile
          way="key"
          value={`${has("key")} key`}
          sub={`${offered("key")} providers take your key`}
          action={
            <Button size="sm" variant="outline">
              Add a key
            </Button>
          }
        />
        <Tile
          way="bal"
          value={BALANCE}
          sub={`Runs ${offered("bal")} providers`}
          action={
            <Button size="sm" variant="outline">
              Add funds
            </Button>
          }
        />
      </div>
      <div className="grid gap-3">
        <h2 className="font-semibold">Runner clouds</h2>
        <TableShell
          cols={["w-[34%]", "w-[12%]", "w-[30%]", "w-[24%]"]}
          head={
            <>
              <TableHead>Provider</TableHead>
              <TableHead className="text-right">Per minute</TableHead>
              <TableHead className="pl-10">
                <span className="flex gap-2">
                  {WAYS.map((w) => (
                    <span key={w} className="flex w-7 justify-center" title={WAY[w].name}>
                      <WayIcon way={w} className="size-3.5" />
                    </span>
                  ))}
                </span>
              </TableHead>
              <TableHead />
            </>
          }
        >
          <Group title="Ready" cols={4}>
            {ROWS.filter(ready).map((r) => (
              <Row4 key={r.id} r={r} />
            ))}
          </Group>
          <Group title="Not set up" cols={4}>
            {ROWS.filter((r) => !ready(r)).map((r) => (
              <Row4 key={r.id} r={r} />
            ))}
          </Group>
        </TableShell>
      </div>
    </>
  );
}

function Row4({ r }: { r: Row }) {
  return (
    <TableRow>
      <TableCell className="py-3">
        <Name id={r.id} label={r.label} />
      </TableCell>
      <Price r={r} />
      <TableCell className="pl-10">
        <Trio r={r} />
      </TableCell>
      <TableCell className="text-right">
        {ready(r) ? <ReadyChip /> : <WayButton way="sub" />}
      </TableCell>
    </TableRow>
  );
}

// ---- 5: Grouped by how you'd start -----------------------------------------------------------
// Groups say what it takes to start: Ready, Ready with your balance (nothing to do), Bring your own
// subscription. The way you'd start with is the row's button.

function Index5() {
  const first = (r: Row) => inOrder(r.set)[0];
  const groups: { title: ReactNode; rows: Row[] }[] = [
    { title: "Billed to your balance", rows: ROWS.filter((r) => first(r) === "bal") },
    {
      title: "Billed by the provider",
      rows: ROWS.filter((r) => first(r) === "sub" || first(r) === "key"),
    },
    { title: "Not set up", rows: ROWS.filter((r) => !ready(r)) },
  ];
  const billed = (r: Row) => {
    const parts = inOrder(r.set).map((w) =>
      w === "bal"
        ? "your balance"
        : `${name(r)}, ${w === "sub" ? "your subscription" : "your key"}`,
    );
    return parts.join(", then ");
  };
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner clouds</h2>
        <Balance />
      </div>
      <TableShell
        cols={["w-[30%]", "w-[10%]", "w-[42%]", "w-[18%]"]}
        head={
          <>
            <TableHead>Provider</TableHead>
            <TableHead className="text-right">Per minute</TableHead>
            <TableHead className="pl-10">Billed to</TableHead>
            <TableHead />
          </>
        }
      >
        {groups
          .filter((g) => g.rows.length)
          .map((g, gi) => (
            <Group key={gi} title={g.title} cols={4}>
              {g.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="py-3">
                    <Name id={r.id} label={r.label} />
                  </TableCell>
                  <Price r={r} />
                  <TableCell className="pl-10 text-sm text-ink-2">
                    {ready(r) ? (
                      <span className="inline-block first-letter:uppercase">{billed(r)}</span>
                    ) : (
                      <span className="text-muted-foreground">
                        {inOrder(r.offers)
                          .map((w) => WAY[w].short)
                          .join(" or ")}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {ready(r) ? <ReadyChip /> : <WayButton way={inOrder(r.offers)[0] as Way} />}
                  </TableCell>
                </TableRow>
              ))}
            </Group>
          ))}
      </TableShell>
    </div>
  );
}

// ---- provider pages --------------------------------------------------------------------------
// Groundbox offers all three ways; this workspace runs it on its balance. Blacksmith offers only a
// subscription, which this workspace has.

function ProviderPage({ v, id }: { v: V; id: "groundbox" | "blacksmith" }) {
  const info = providerInfo(id);
  const r = ROWS.find((row) => row.id === id) as Row;
  return (
    <section className="grid gap-8">
      <span className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground">
        <ArrowLeftIcon aria-hidden className="size-4" />
        Providers
      </span>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 grow basis-md items-center gap-3.5">
          <ProviderMark provider={id} className="size-12 rounded-[10px]" />
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl leading-tight font-bold tracking-[-0.01em]">{info.name}</h1>
              {ready(r) ? <ReadyChip /> : <NotSetUpChip />}
            </div>
            <p className="text-muted-foreground">{info.summary}</p>
          </div>
        </div>
        <Button variant="outline">
          Docs
          <ArrowUpRightIcon aria-hidden className="size-3.5" />
        </Button>
      </header>
      <div>
        <nav className="-mt-2 mb-8 flex gap-5 shadow-[inset_0_-1px_0_var(--color-border)]">
          {["Overview", "Evaluations", "Pricing", "Connection"].map((t, i) => (
            <span
              key={t}
              className={cn(
                "border-b-2 pb-2 text-sm",
                i === 0
                  ? "border-foreground font-medium text-foreground"
                  : "border-transparent text-muted-foreground",
              )}
            >
              {t}
            </span>
          ))}
        </nav>
        <div className="grid max-w-4xl gap-8">
          {v === "1" && <Provider1 r={r} />}
          {v === "2" && <Provider2 r={r} />}
          {v === "3" && <Provider3 r={r} />}
          {v === "4" && <Provider4 r={r} />}
          {v === "5" && <Provider5 r={r} />}
        </div>
      </div>
    </section>
  );
}

const name = (r: Row) => providerInfo(r.id).name;
const wayDetail = (r: Row, w: Way) =>
  w === "bal"
    ? `${r.min} a minute · ${BALANCE} left`
    : w === "sub"
      ? `Your ${name(r)} plan`
      : `Your ${name(r)} account`;

// 1: one row per offered way, settings style, with the way it's in use marked.
function Provider1({ r }: { r: Row }) {
  return (
    <div className="grid gap-2">
      <h2 className="font-semibold">Ways to use {name(r)}</h2>
      <div className="rounded-xl border bg-card px-4">
        {inOrder(r.offers).map((w) => (
          <div
            key={w}
            className="flex items-center justify-between gap-4 border-b py-3.5 last:border-b-0"
          >
            <span className="flex items-center gap-3">
              <WayIcon way={w} className={r.set.includes(w) ? GREEN : "text-muted-foreground"} />
              <span className="grid gap-0.5">
                <span className="font-medium">{WAY[w].name}</span>
                <span className="text-sm text-muted-foreground">
                  {r.set.includes(w) ? wayDetail(r, w) : WAY[w].billed}
                </span>
              </span>
            </span>
            {r.set.includes(w) ? <ReadyChip>In use</ReadyChip> : <WayButton way={w} />}
          </div>
        ))}
      </div>
    </div>
  );
}

// 2: a "Runs on" summary on top, with the other ways in a menu.
function Provider2({ r }: { r: Row }) {
  const set = inOrder(r.set);
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-4">
      <div className="grid gap-1">
        <span className="text-sm text-muted-foreground">Runs on</span>
        <span className="flex flex-wrap items-center gap-2 font-medium">
          {set.map((w, i) => (
            <span key={w} className="inline-flex items-center gap-1.5">
              {i > 0 && <span className="font-normal text-muted-foreground">then</span>}
              <WayIcon way={w} className={GREEN} />
              {WAY[w].name}
            </span>
          ))}
        </span>
        <span className="text-sm text-muted-foreground">{wayDetail(r, set[0] as Way)}</span>
      </div>
      <SetUpMenu r={r} open />
    </div>
  );
}

// 3: the ways as an ordered list, the order the Router spends them in, with unoffered ones named.
function Provider3({ r }: { r: Row }) {
  const missing = WAYS.filter((w) => !r.offers.includes(w));
  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Paid with, in this order</h2>
      </div>
      <ol className="grid gap-2">
        {inOrder(r.offers).map((w, i) => (
          <li key={w} className="flex items-center gap-3 rounded-xl border bg-card px-3 py-3">
            <GripVerticalIcon aria-hidden className="size-4 text-muted-foreground" />
            <span className="w-4 text-sm text-muted-foreground">{i + 1}</span>
            <WayIcon way={w} className={r.set.includes(w) ? GREEN : "text-muted-foreground"} />
            <span className="grid grow gap-0.5">
              <span className={cn("font-medium", !r.set.includes(w) && "text-muted-foreground")}>
                {WAY[w].name}
              </span>
              <span className="text-sm text-muted-foreground">
                {r.set.includes(w) ? wayDetail(r, w) : "Skipped until you set it up"}
              </span>
            </span>
            {!r.set.includes(w) && <WayButton way={w} />}
          </li>
        ))}
      </ol>
      {missing.length > 0 && (
        <p className="text-sm text-muted-foreground">
          {name(r)} doesn't offer {missing.map((w) => WAY[w].name.toLowerCase()).join(" or ")}.
        </p>
      )}
    </div>
  );
}

// 4: three tiles, always all three, the ones the provider doesn't offer faded.
function Provider4({ r }: { r: Row }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {WAYS.map((w) => {
        const offered = r.offers.includes(w);
        const on = r.set.includes(w);
        return (
          <div
            key={w}
            className={cn(
              "grid content-between gap-4 rounded-xl border p-4",
              offered ? "bg-card" : "border-dashed opacity-50",
              on && "border-emerald-500/40",
            )}
          >
            <div className="grid gap-1">
              <span className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-sm text-muted-foreground">
                  <WayIcon way={w} className={on ? GREEN : undefined} />
                  {WAY[w].name}
                </span>
                {on && <CheckIcon aria-hidden className={cn("size-4", GREEN)} />}
              </span>
              <span className="text-lg font-semibold">
                {!offered ? "Not offered" : on ? "In use" : "Available"}
              </span>
              <span className="text-sm text-muted-foreground">
                {!offered ? `${name(r)} doesn't offer this` : on ? wayDetail(r, w) : WAY[w].billed}
              </span>
            </div>
            <div>{offered && !on && <WayButton way={w} />}</div>
          </div>
        );
      })}
    </div>
  );
}

// 5: a comparison, like a plans table: who bills you, what you need, price, action.
function Provider5({ r }: { r: Row }) {
  const cell = "border-t px-4 py-3 text-sm";
  return (
    <div className="grid gap-2">
      <h2 className="font-semibold">Ways to use {name(r)}</h2>
      <div className="grid grid-cols-[10rem_repeat(3,minmax(0,1fr))] overflow-hidden rounded-xl border bg-card">
        <span />
        {WAYS.map((w) => (
          <span
            key={w}
            className={cn(
              "flex items-center gap-2 px-4 py-3 font-medium",
              !r.offers.includes(w) && "text-muted-foreground/50",
            )}
          >
            <WayIcon way={w} className={r.set.includes(w) ? GREEN : "text-muted-foreground"} />
            {WAY[w].name}
          </span>
        ))}
        {(
          [
            ["Billed", (w: Way) => (w === "bal" ? "By RelayRunner" : `By ${name(r)}`)],
            ["You need", (w: Way) => WAY[w].needs],
            ["Price", (w: Way) => (w === "sub" ? "Your plan's price" : `${r.min} a minute`)],
          ] as const
        ).map(([label, value]) => (
          <div key={label} className="contents">
            <span className={cn(cell, "text-muted-foreground")}>{label}</span>
            {WAYS.map((w) => (
              <span
                key={w}
                className={cn(cell, !r.offers.includes(w) && "text-muted-foreground/40")}
              >
                {r.offers.includes(w) ? value(w) : "—"}
              </span>
            ))}
          </div>
        ))}
        <span className={cell} />
        {WAYS.map((w) => (
          <span key={w} className={cell}>
            {!r.offers.includes(w) ? (
              <span className="text-muted-foreground/50">Not offered</span>
            ) : r.set.includes(w) ? (
              <ReadyChip>In use</ReadyChip>
            ) : (
              <WayButton way={w} />
            )}
          </span>
        ))}
      </div>
    </div>
  );
}

// ---- Router: one step per provider, its ways in order ------------------------------------------

function RouterPage() {
  const step = (id: string, cap: string, sources: { way: Way; note: string }[]) => (
    <li className="flex items-start gap-3 rounded-xl border bg-card p-3">
      <GripVerticalIcon aria-hidden className="mt-1.5 size-4 text-muted-foreground" />
      <div className="grid min-w-0 grow gap-2">
        <div className="flex items-center justify-between gap-3">
          <Name id={id} />
          <span className="text-sm text-muted-foreground">{cap}</span>
        </div>
        {sources.length > 0 && (
          <ol className="ml-10 grid gap-1">
            {sources.map((s, i) => (
              <li key={s.way} className="flex items-center gap-2 text-sm">
                <span className="w-4 text-xs text-muted-foreground">{i + 1}</span>
                <WayIcon
                  way={s.way}
                  className={s.way === "bal" ? "text-muted-foreground" : GREEN}
                />
                <span>{WAY[s.way].name}</span>
                <span className="text-muted-foreground">· {s.note}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </li>
  );
  return (
    <section className="grid max-w-3xl gap-6">
      <PageHeader title="Router" />
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner order</h2>
        <Balance />
      </div>
      <ol className="grid gap-2">
        {step("github", "While under 80% of free minutes", [])}
        {step("boat", "No cap", [
          { way: "sub", note: "$20 of VM time, $6.40 left" },
          { way: "bal", note: "once the plan is used up" },
        ])}
        {step("instabox", "While under $30 this month", [
          { way: "key", note: "billed by InstaBox" },
          { way: "bal", note: "if your key is refused" },
        ])}
        {step("modal", "No cap", [{ way: "bal", note: "$0.0047 a minute" }])}
        {step("blacksmith", "No cap", [{ way: "sub", note: "billed by Blacksmith" }])}
      </ol>
    </section>
  );
}
