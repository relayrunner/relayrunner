// PROTOTYPE ONLY (branch, no PR): where the balance, keys and spend live across the app, now that
// a provider can run on your subscription, your key or the RelayRunner balance. Sample data.
// /proto-loop?v=a|b|c&page=providers|balance|spend|groundbox|router
//   a: Providers owns the money (tabs Runner clouds / Balance)
//   b: Billing is its own page (Balance / Spend / Plan)
//   c: Balance in the sidebar; spend under Usage
import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  EllipsisIcon,
  GripVerticalIcon,
  KeyRoundIcon,
  PlugIcon,
  TriangleAlertIcon,
  WalletIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/page-header";
import { ProviderMark } from "@/components/providers";
import { TrustSeal } from "@/components/provider-trust";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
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

type V = "a" | "b" | "c";
type Page = "providers" | "balance" | "spend" | "groundbox" | "router";
const PAGES: Page[] = ["providers", "balance", "spend", "groundbox", "router"];

export const Route = createFileRoute("/_authed/_workspace/proto-loop")({
  validateSearch: (s: Record<string, unknown>): { v: V; page: Page } => ({
    v: s.v === "b" || s.v === "c" ? s.v : "a",
    page: PAGES.find((p) => p === s.page) ?? "providers",
  }),
  component: Proto,
});

type Way = "sub" | "key" | "bal";
const WAYS: Way[] = ["sub", "key", "bal"];
const WAY: Record<Way, { name: string; short: string; icon: typeof PlugIcon }> = {
  sub: { name: "Your subscription", short: "Subscription", icon: PlugIcon },
  key: { name: "Your API key", short: "Your key", icon: KeyRoundIcon },
  bal: { name: "RelayRunner balance", short: "Balance", icon: WalletIcon },
};

type Row = { id: string; label: string; min: string; offers: Way[]; set: Way[] };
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
const ready = (r: Row) => r.set.length > 0;
const inOrder = (ways: Way[]) => WAYS.filter((w) => ways.includes(w));
const CHIP =
  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap";

function Proto() {
  const { v, page } = Route.useSearch();
  if (page === "router") return <RouterPage />;
  if (page === "groundbox") return <ProviderPage />;
  if (page === "balance" || page === "spend") return <MoneyPage v={v} page={page} />;
  return <ProvidersPage v={v} />;
}

// ---- Shared bits -------------------------------------------------------------------------------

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

function Tabs({ tabs, value }: { tabs: string[]; value: string }) {
  return (
    <nav className="-mt-2 mb-8 flex gap-5 shadow-[inset_0_-1px_0_var(--color-border)]">
      {tabs.map((t) => (
        <span
          key={t}
          className={cn(
            "border-b-2 pb-2 text-sm whitespace-nowrap",
            t === value
              ? "border-foreground font-medium text-foreground"
              : "border-transparent text-muted-foreground",
          )}
        >
          {t}
        </span>
      ))}
    </nav>
  );
}

function Group({ title, cols, children }: { title: string; cols: number; children: ReactNode }) {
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

function Chips({ row }: { row: Row }) {
  return (
    <span className="flex flex-wrap gap-1.5">
      {inOrder(row.offers).map((w) => {
        const Icon = WAY[w].icon;
        const on = row.set.includes(w);
        return (
          <span
            key={w}
            className={cn(
              CHIP,
              on ? "text-foreground" : "border-dashed border-border/60 text-muted-foreground/60",
            )}
          >
            <Icon aria-hidden className="size-3.5" />
            {WAY[w].short}
          </span>
        );
      })}
    </span>
  );
}

const money = "font-mono tabular-nums";

// ---- Providers ---------------------------------------------------------------------------------

function ProvidersPage({ v }: { v: V }) {
  return (
    <section>
      <PageHeader title="Providers" />
      {v === "a" && <Tabs tabs={["Runner clouds", "Balance"]} value="Runner clouds" />}
      <div className="grid gap-3">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">{v === "a" ? "" : "Runner clouds"}</h2>
          {v !== "c" && (
            <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
              <WalletIcon aria-hidden className="size-4" />
              Balance <span className={cn(money, "text-foreground")}>$42.10</span>
              {v === "b" && <span className="text-go">Billing</span>}
            </span>
          )}
        </div>
        <ProviderTable />
      </div>
    </section>
  );
}

function ProviderTable() {
  const body = (list: Row[]) =>
    list.map((r) => {
      const offered = inOrder(r.offers);
      const way = offered.includes("bal") ? "bal" : offered[0];
      return (
        <TableRow key={r.id}>
          <TableCell className="py-3">
            <Name id={r.id} label={r.label} />
          </TableCell>
          <TableCell className="text-right font-mono text-[13px]">{r.min}</TableCell>
          <TableCell className="pl-10">
            <Chips row={r} />
          </TableCell>
          <TableCell className="text-right">
            {!ready(r) && (
              <Button size="sm" variant="outline">
                {way === "bal" ? "Add funds" : "Install GitHub App"}
                {way === "sub" && <ArrowUpRightIcon aria-hidden />}
              </Button>
            )}
          </TableCell>
        </TableRow>
      );
    });
  return (
    <Table className="table-fixed tabular-nums">
      <colgroup>
        {["w-[30%]", "w-[10%]", "w-[42%]", "w-[18%]"].map((c, i) => (
          <col key={i} className={c} />
        ))}
      </colgroup>
      <TableHeader>
        <TableRow>
          <TableHead>Provider</TableHead>
          <TableHead className="text-right">Per minute</TableHead>
          <TableHead className="pl-10">Ways to use it</TableHead>
          <TableHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        <Group title="Ready" cols={4}>
          {body(ROWS.filter(ready))}
        </Group>
        <Group title="Not set up" cols={4}>
          {body(ROWS.filter((r) => !ready(r)))}
        </Group>
      </TableBody>
    </Table>
  );
}

// ---- Balance and spend -------------------------------------------------------------------------

const SPEND = [
  { id: "groundbox", way: "bal" as Way, jobs: 214, amount: "$3.12" },
  { id: "boat", way: "bal" as Way, jobs: 31, amount: "$1.40", note: "after the plan" },
  { id: "celesto", way: "bal" as Way, jobs: 96, amount: "$0.84" },
  { id: "modal", way: "bal" as Way, jobs: 12, amount: "$0.56" },
  { id: "instabox", way: "key" as Way, jobs: 140, amount: "$0.61", note: "billed by InstaBox" },
  { id: "blacksmith", way: "sub" as Way, jobs: 380, amount: "1,140 min", note: "of 3,000 free" },
  { id: "depot", way: "sub" as Way, jobs: 38, amount: "$12.40", note: "billed by Depot" },
];

const LEDGER = [
  ["Dec 19, 11:04 PM", "e2e", "Groundbox · groundbox-2vcpu", "-$0.036", "$42.10"],
  ["Dec 19, 10:54 PM", "build", "Celesto · celesto-standard", "-$0.012", "$42.136"],
  ["Dec 19, 9:17 PM", "lint", "Boat · boat-small", "-$0.021", "$42.148"],
  ["Dec 19, 5:37 PM", "Auto top-up", "Charged to the saved card", "+$25.00", "$42.169"],
  ["Dec 19, 4:26 PM", "test (ubuntu)", "Modal · 2 vCPU sandbox", "-$0.094", "$17.169"],
  ["Dec 19, 1:12 PM", "typecheck", "Groundbox · groundbox-2vcpu", "-$0.045", "$17.263"],
];

function MoneyPage({ v, page }: { v: V; page: "balance" | "spend" }) {
  if (v === "a")
    return (
      <section>
        <PageHeader title="Providers" />
        <Tabs tabs={["Runner clouds", "Balance"]} value="Balance" />
        <div className="grid gap-4">
          <BalanceCard />
          <AutoTopUp />
          <SpendByProvider ways={["bal"]} title="Paid from your balance this month" />
          <Ledger />
        </div>
      </section>
    );
  if (v === "b")
    return (
      <section>
        <PageHeader title="Billing" />
        <Tabs tabs={["Balance", "Spend", "Plan"]} value={page === "spend" ? "Spend" : "Balance"} />
        {page === "spend" ? (
          <div className="grid gap-4">
            <SpendTiles />
            <SpendByProvider ways={["bal", "key", "sub"]} title="By provider this month" />
          </div>
        ) : (
          <div className="grid gap-4">
            <BalanceCard />
            <AutoTopUp />
            <Ledger />
          </div>
        )}
      </section>
    );
  return (
    <section>
      <PageHeader title="Usage" />
      <Tabs tabs={["Overview", "Pull requests", "Spend"]} value="Spend" />
      <div className="grid gap-4">
        <BalanceCard />
        <SpendTiles />
        <SpendByProvider ways={["bal", "key", "sub"]} title="By provider this month" />
        <Ledger />
      </div>
    </section>
  );
}

function BalanceCard() {
  return (
    <Card className="py-4">
      <CardHeader className="flex flex-wrap items-start justify-between gap-4 px-4">
        <div className="grid gap-1">
          <CardDescription>Current balance</CardDescription>
          <CardTitle className="text-2xl font-semibold tabular-nums">$42.10</CardTitle>
          <p className="text-sm text-muted-foreground">
            $1.19 held · $40.91 available · runs Boat, Celesto, Groundbox, InstaBox and Modal
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted-foreground">$</span>
          <Input className="w-24" defaultValue="25" />
          <Button>Add funds</Button>
        </div>
      </CardHeader>
    </Card>
  );
}

function AutoTopUp() {
  return (
    <Card className="py-4">
      <CardHeader className="flex items-center justify-between gap-4 px-4">
        <div className="grid gap-1">
          <CardTitle className="text-sm">Auto top-up</CardTitle>
          <CardDescription>
            Adds $25 when the available balance falls below $10 · Visa ending 4242
          </CardDescription>
        </div>
        <Button variant="outline" size="sm">
          Manage
        </Button>
      </CardHeader>
    </Card>
  );
}

function SpendTiles() {
  const tiles = [
    ["From your balance", "$5.92", "341 jobs on Boat, Celesto, Groundbox, Modal"],
    ["On your keys", "$0.61", "140 jobs, billed by InstaBox"],
    ["On your subscriptions", "418 jobs", "Blacksmith, Boat, Depot"],
  ];
  return (
    <div className="grid grid-cols-3 gap-4">
      {tiles.map(([t, n, s]) => (
        <Card key={t} className="py-4">
          <CardHeader className="grid gap-1 px-4">
            <CardDescription>{t}</CardDescription>
            <CardTitle className="text-2xl font-semibold tabular-nums">{n}</CardTitle>
            <p className="text-sm text-muted-foreground">{s}</p>
          </CardHeader>
        </Card>
      ))}
    </div>
  );
}

function SpendByProvider({ ways, title }: { ways: Way[]; title: string }) {
  const rows = SPEND.filter((r) => ways.includes(r.way));
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">{title}</CardTitle>
      </CardHeader>
      <CardContent className="px-4">
        <Table className="tabular-nums">
          <TableHeader>
            <TableRow>
              <TableHead>Provider</TableHead>
              {ways.length > 1 && <TableHead>Paid with</TableHead>}
              <TableHead className="text-right">Jobs</TableHead>
              <TableHead className="text-right">Spent</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => {
              const Icon = WAY[r.way].icon;
              return (
                <TableRow key={r.id}>
                  <TableCell className="py-2.5">
                    <Name id={r.id} />
                  </TableCell>
                  {ways.length > 1 && (
                    <TableCell>
                      <span className="inline-flex items-center gap-1.5 text-[13px]">
                        <Icon aria-hidden className="size-3.5 text-muted-foreground" />
                        {WAY[r.way].short}
                      </span>
                    </TableCell>
                  )}
                  <TableCell className="text-right">{r.jobs}</TableCell>
                  <TableCell className="text-right">
                    <span className={money}>{r.amount}</span>
                    {r.note && (
                      <span className="block text-xs text-muted-foreground">{r.note}</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function Ledger() {
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Transactions</CardTitle>
      </CardHeader>
      <CardContent className="px-4">
        <Table className="tabular-nums">
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Description</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead className="text-right">Balance</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {LEDGER.map(([d, t, s, a, b]) => (
              <TableRow key={d}>
                <TableCell className="text-muted-foreground">{d}</TableCell>
                <TableCell>
                  <span className="block">{t}</span>
                  <span className="text-xs text-muted-foreground">{s}</span>
                </TableCell>
                <TableCell
                  className={cn("text-right", money, a?.startsWith("+") && "text-emerald-400")}
                >
                  {a}
                </TableCell>
                <TableCell className={cn("text-right", money)}>{b}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

// ---- Groundbox page ----------------------------------------------------------------------------

function ProviderPage() {
  const info = providerInfo("groundbox");
  const rows: { way: Way; detail: ReactNode; end: ReactNode }[] = [
    {
      way: "sub",
      detail: "Billed by Groundbox on your plan",
      end: (
        <Button size="sm" variant="outline">
          Install GitHub App <ArrowUpRightIcon aria-hidden />
        </Button>
      ),
    },
    {
      way: "key",
      detail: "Billed by Groundbox to your account",
      end: (
        <Button size="sm" variant="outline">
          Add key
        </Button>
      ),
    },
    {
      way: "bal",
      detail: (
        <>
          $0.003 a minute · <span className="text-foreground">$3.12 this month</span> ·{" "}
          <span className="text-go">Transactions</span>
        </>
      ),
      end: <span className={cn(CHIP, "text-foreground")}>In use</span>,
    },
  ];
  return (
    <section className="grid gap-8">
      <div className="grid gap-4">
        <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <ArrowLeftIcon aria-hidden className="size-4" /> Providers
        </span>
        <div className="flex items-start gap-4">
          <ProviderMark provider="groundbox" className="size-12 shrink-0 rounded-lg" />
          <div className="grid gap-1">
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-semibold">{info.name}</h1>
              <span className={cn(CHIP, "text-foreground")}>Ready</span>
            </div>
            <p className="text-muted-foreground">
              Linux x64, Linux arm64, Windows and macOS runners for GitHub Actions, each job on a
              fresh single-use VM, billed per second.
            </p>
          </div>
        </div>
        <nav className="flex gap-5 shadow-[inset_0_-1px_0_var(--color-border)]">
          {["Overview", "Evaluations", "Pricing", "Connection"].map((t) => (
            <span
              key={t}
              className={cn(
                "border-b-2 pb-2 text-sm",
                t === "Overview"
                  ? "border-foreground font-medium"
                  : "border-transparent text-muted-foreground",
              )}
            >
              {t}
            </span>
          ))}
        </nav>
      </div>
      <div className="grid max-w-[896px] gap-3">
        <h2 className="font-semibold">Ways to use Groundbox</h2>
        <div className="divide-y rounded-xl border bg-card px-4">
          {rows.map(({ way, detail, end }) => {
            const Icon = WAY[way].icon;
            return (
              <div key={way} className="flex items-center gap-4 py-3.5">
                <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <div className="grid flex-1 gap-0.5">
                  <span className="font-medium">{WAY[way].name}</span>
                  <span className="text-sm text-muted-foreground">{detail}</span>
                </div>
                {end}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

// ---- Router ------------------------------------------------------------------------------------

type Step = {
  id: string;
  name: string;
  usage: ReactNode;
  cap: string;
  pays?: { way: Way; note: string }[];
  warn?: string;
  next: string;
};
const bar = (pct: number, color = "bg-amber-500") => (
  <span className="inline-block h-1.5 w-24 overflow-hidden rounded-full bg-muted align-middle">
    <span className={cn("block h-full", color)} style={{ width: `${pct}%` }} />
  </span>
);
const STEPS: Step[] = [
  {
    id: "github",
    name: "GitHub-hosted",
    usage: (
      <>
        {bar(82)} <span className={money}>1,640 / 2,000 min</span>
      </>
    ),
    cap: "$0",
    next: "Once GitHub-hosted's included minutes are used",
  },
  {
    id: "blacksmith",
    name: "Blacksmith",
    usage: (
      <>
        {bar(71, "bg-zinc-400")} <span className={money}>2,140 / 3,000 min</span>
      </>
    ),
    cap: "$0",
    next: "Once Blacksmith's free minutes are used",
  },
  {
    id: "boat",
    name: "Boat",
    usage: (
      <>
        {bar(83)} <span className={money}>$41.60 / $50</span>
      </>
    ),
    cap: "$50",
    pays: [
      { way: "sub", note: "$20 of VM time, $6.40 left" },
      { way: "bal", note: "once the plan is used up" },
    ],
    next: "Once $50 is spent on Boat",
  },
  {
    id: "groundbox",
    name: "Groundbox",
    usage: <span className={money}>$3.12 spent</span>,
    cap: "$30",
    pays: [{ way: "bal", note: "$0.003 a minute" }],
    next: "Once $30 is spent on Groundbox",
  },
  {
    id: "modal",
    name: "Modal",
    usage: <span className={money}>$0.56 spent</span>,
    cap: "Unlimited",
    pays: [{ way: "bal", note: "$0.0047 a minute" }],
    next: "When Modal can't start the job",
  },
  {
    id: "depot",
    name: "Depot",
    usage: <span className={money}>$12.40 spent</span>,
    cap: "Unlimited",
    next: "",
  },
];

function RouterPage() {
  return (
    <section>
      <PageHeader title="Router">
        Where jobs go. Each job takes the first step that can run it.
      </PageHeader>
      <div className="flex gap-6">
        <div className="min-w-0 flex-1">
          <div className="overflow-hidden rounded-xl border bg-card">
            <div className="grid grid-cols-[1fr_15rem_7rem_2rem] gap-3 border-b px-4 py-2 text-xs text-muted-foreground">
              <span className="pl-7">Runner</span>
              <span>Usage</span>
              <span>Spend cap</span>
              <span />
            </div>
            {STEPS.map((s) => {
              const name = s.id === "github" ? "GitHub" : s.name;
              return (
                <div key={s.id} className="border-b last:border-b-0">
                  <div className="grid grid-cols-[1fr_15rem_7rem_2rem] items-center gap-3 px-4 py-3">
                    <span className="flex items-center gap-2">
                      <GripVerticalIcon aria-hidden className="size-4 text-muted-foreground/60" />
                      <ProviderMark provider={s.id} className="size-6 rounded-md" />
                      <span className="font-medium">{name === "GitHub" ? s.name : s.name}</span>
                    </span>
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      {s.usage}
                    </span>
                    <span className="inline-flex items-center gap-1 text-sm">
                      {s.cap}{" "}
                      <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
                    </span>
                    <EllipsisIcon aria-hidden className="size-4 text-muted-foreground" />
                  </div>
                  {s.pays && (
                    <div className="grid gap-1 px-4 pb-3 pl-[4.25rem] text-[13px]">
                      {s.pays.map((p, i) => {
                        const Icon = WAY[p.way].icon;
                        return (
                          <span key={p.way} className="flex items-center gap-2">
                            {s.pays!.length > 1 && (
                              <span className="w-3 text-xs text-muted-foreground">{i + 1}</span>
                            )}
                            <Icon aria-hidden className="size-3.5 text-muted-foreground" />
                            <span>{WAY[p.way].name}</span>
                            <span className="text-muted-foreground">· {p.note}</span>
                          </span>
                        );
                      })}
                      {s.warn && (
                        <span className="flex items-center gap-1.5 text-muted-foreground">
                          <TriangleAlertIcon
                            aria-hidden
                            className="size-3.5 text-[var(--rr-run)]"
                          />
                          {s.warn} <span className="text-go">Add funds</span>
                        </span>
                      )}
                    </div>
                  )}
                  {s.next && (
                    <div className="border-t bg-muted/20 px-4 py-1.5 pl-[3.25rem] text-xs text-muted-foreground">
                      ↓ {s.next}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <aside className="grid w-56 shrink-0 content-start gap-5 text-sm">
          <div className="grid gap-1 border-b pb-4">
            <span className="text-xs text-muted-foreground">Past 7 days</span>
            <span className="flex justify-between">
              <span className="font-medium">91% first choice</span>
              <span className="text-muted-foreground">889 jobs</span>
            </span>
          </div>
          <div className="grid gap-1 border-b pb-4">
            <span className="text-xs text-muted-foreground">Balance</span>
            <span className="flex items-baseline justify-between">
              <span className={cn(money, "font-medium")}>$42.10</span>
              <span className="text-go">Add funds</span>
            </span>
            <span className="text-xs text-muted-foreground">
              Pays Boat, Groundbox and Modal steps · auto top-up on
            </span>
          </div>
          <div className="grid gap-1">
            <span className="text-xs text-muted-foreground">Repos</span>
            <span className="flex justify-between">
              2 of 5 routed <span className="text-go">Route a repo</span>
            </span>
          </div>
        </aside>
      </div>
    </section>
  );
}
