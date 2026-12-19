// PROTOTYPE ONLY (branch, no PR): design directions for using a provider two ways, through your own
// account with it or on demand from your RelayRunner balance. Sample data throughout.
// /proto-access?v=a|b|c&page=index|provider|router&bal=0
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CircleDashedIcon,
  GripVerticalIcon,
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

type Search = { v: "a" | "b" | "c"; page: "index" | "provider" | "router"; bal: boolean };

export const Route = createFileRoute("/_authed/_workspace/proto-access")({
  validateSearch: (s: Record<string, unknown>): Search => ({
    v: s.v === "b" || s.v === "c" ? s.v : "a",
    page: s.page === "provider" || s.page === "router" ? s.page : "index",
    bal: !s.empty,
  }),
  component: Proto,
});

type Row = {
  id: string;
  label: string;
  min: string;
  hour: string;
  plan: string;
  trial?: string;
  free: string;
  /** Connected with the workspace's own account (GitHub App / token). */
  account: boolean;
  /** On RelayRunner's provider network: runs on demand from the balance. */
  network: boolean;
};

const ROWS: Row[] = [
  {
    id: "blacksmith",
    label: "blacksmith-2vcpu-ubuntu-2404",
    min: "$0.004",
    hour: "$0.24",
    plan: "Pay as you go",
    free: "3,000 min a month",
    account: true,
    network: false,
  },
  {
    id: "boat",
    label: "boat-small",
    min: "$0.00175",
    hour: "$0.10",
    plan: "$20/mo · $20 of VM time",
    free: "None",
    account: true,
    network: true,
  },
  {
    id: "celesto",
    label: "celesto-standard",
    min: "$0.0005",
    hour: "$0.03",
    plan: "Pay as you go",
    free: "$5 once, for 30 days",
    account: false,
    network: true,
  },
  {
    id: "depot",
    label: "depot-ubuntu-24.04",
    min: "$0.006",
    hour: "$0.36",
    plan: "$20/mo · 2,000 min",
    trial: "7-day free trial",
    free: "None",
    account: true,
    network: false,
  },
  {
    id: "github",
    label: "ubuntu-latest",
    min: "$0.006",
    hour: "$0.36",
    plan: "With your GitHub plan",
    free: "2,000 min a month",
    account: true,
    network: false,
  },
  {
    id: "groundbox",
    label: "groundbox-2vcpu",
    min: "$0.003",
    hour: "$0.18",
    plan: "Pay as you go",
    free: "None",
    account: false,
    network: true,
  },
  {
    id: "instabox",
    label: "instabox-small",
    min: "$0.00028",
    hour: "$0.02",
    plan: "$20/mo · $20 credit",
    free: "None",
    account: false,
    network: true,
  },
  {
    id: "latchkey",
    label: "latchkey-small",
    min: "$0.0025",
    hour: "$0.15",
    plan: "$5/mo · 2,000 min",
    trial: "30-day free trial",
    free: "None",
    account: false,
    network: false,
  },
  {
    id: "ubicloud",
    label: "ubicloud-standard-2",
    min: "$0.002",
    hour: "$0.12",
    plan: "Pay as you go",
    free: "$2.50 a month",
    account: false,
    network: false,
  },
  {
    id: "warpbuild",
    label: "warp-ubuntu-latest-x64-2x",
    min: "$0.004",
    hour: "$0.24",
    plan: "Pay as you go",
    free: "$10 once, at sign-up",
    account: false,
    network: false,
  },
];

const BALANCE = "$42.10";

function Proto() {
  const { v, page, bal } = Route.useSearch();
  if (page === "router") return <RouterPage />;
  if (page === "provider") return <ProviderPage v={v} bal={bal} />;
  return (
    <section>
      <PageHeader title="Providers" />
      <div className="grid gap-8">
        {v === "a" && <IndexA bal={bal} />}
        {v === "b" && <IndexB bal={bal} />}
        {v === "c" && <IndexC bal={bal} />}
      </div>
    </section>
  );
}

// ---- shared bits -------------------------------------------------------------------------------

const CHIP =
  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap";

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

function Connect({ label = "Connect" }: { label?: string }) {
  return (
    <Button size="sm" variant="outline">
      {label}
      <ArrowUpRightIcon aria-hidden />
    </Button>
  );
}

function AddBalance({ primary = false }: { primary?: boolean }) {
  return (
    <Button size="sm" variant={primary ? "default" : "outline"}>
      <WalletIcon aria-hidden />
      Add balance
    </Button>
  );
}

function BalancePill({ bal }: { bal: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
      <WalletIcon aria-hidden className="size-4" />
      Balance
      <span className={cn("font-mono tabular-nums", bal ? "text-foreground" : "text-run")}>
        {bal ? BALANCE : "$0.00"}
      </span>
    </span>
  );
}

const Mark = ({ done }: { done: boolean }) =>
  done ? (
    <CheckIcon aria-hidden className="size-3.5 text-emerald-600 dark:text-emerald-400" />
  ) : (
    <CircleDashedIcon aria-hidden className="size-3.5" />
  );

function Picker() {
  // The platform/size/sort row, as on today's page (static here).
  const opt = (label: string, on = false) => (
    <span
      className={cn(
        "rounded-md px-3 py-1.5 text-sm",
        on ? "bg-muted font-medium text-foreground" : "text-foreground/90",
      )}
    >
      {label}
    </span>
  );
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
      <span className="flex gap-1">
        {opt("Linux x64", true)}
        {opt("Linux Arm")}
        {opt("Windows")}
        {opt("macOS")}
      </span>
      <span className="flex gap-1">
        {opt("2 vCPU", true)}
        {opt("4 vCPU")}
        {opt("8 vCPU")}
        {opt("16 vCPU")}
      </span>
      <span className="ml-auto flex items-center gap-2 text-sm text-muted-foreground">
        Sort {opt("Name", true)} {opt("Price")}
      </span>
    </div>
  );
}

const priceCells = (r: Row, hour = true) => (
  <>
    <TableCell className="text-right font-mono text-[13px] whitespace-nowrap">{r.min}</TableCell>
    {hour && (
      <TableCell className="text-right font-mono text-[13px] whitespace-nowrap text-ink-2">
        {r.hour}
      </TableCell>
    )}
  </>
);

const planCells = (r: Row, free = true) => (
  <>
    <TableCell className="pl-10">
      <span className="grid leading-tight">
        <span className="truncate">{r.plan}</span>
        {r.trial && <span className="truncate text-xs text-muted-foreground">{r.trial}</span>}
      </span>
    </TableCell>
    {free && (
      <TableCell
        className={cn("truncate", r.free === "None" ? "text-muted-foreground" : "text-ink-2")}
      >
        {r.free}
      </TableCell>
    )}
  </>
);

// ---- A: one "Ready" state, how it's paid as a quiet tag -------------------------------------------

/** How a ready provider gets paid for. */
function SourceTag({ r }: { r: Row }) {
  const tag = (icon: ReactNode, text: string) => (
    <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
      {icon}
      {text}
    </span>
  );
  const check = <CheckIcon aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />;
  if (r.id === "github") return tag(check, "Included");
  if (r.account && r.network) return tag(check, "Your plan, then balance");
  if (r.account) return tag(check, "Your plan");
  return tag(
    <WalletIcon aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />,
    "Balance",
  );
}

function IndexA({ bal }: { bal: boolean }) {
  const ready = (r: Row) => r.account || (r.network && bal);
  const action = (r: Row) => (r.network ? <AddBalance /> : <Connect />);
  const rows = (list: Row[]) =>
    list.map((r) => (
      <TableRow key={r.id}>
        <TableCell className="py-3">
          <Name id={r.id} label={r.label} />
        </TableCell>
        {priceCells(r)}
        {planCells(r)}
        <TableCell className="text-right">{ready(r) ? <SourceTag r={r} /> : action(r)}</TableCell>
      </TableRow>
    ));
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner clouds</h2>
        <BalancePill bal={bal} />
      </div>
      <Picker />
      <Table className="table-fixed tabular-nums">
        <colgroup>
          <col className="w-[25%]" />
          <col className="w-[8%]" />
          <col className="w-[8%]" />
          <col className="w-[24%]" />
          <col className="w-[17%]" />
          <col className="w-[18%]" />
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Provider</TableHead>
            <TableHead className="text-right">Per minute</TableHead>
            <TableHead className="text-right">Per hour</TableHead>
            <TableHead className="pl-10">Plan</TableHead>
            <TableHead>Free</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          <Group title="Ready" cols={6}>
            {rows(ROWS.filter(ready))}
          </Group>
          <Group title="Not set up" cols={6}>
            {rows(ROWS.filter((r) => !ready(r)))}
          </Group>
        </TableBody>
      </Table>
    </div>
  );
}

// ---- B: both ways as columns ---------------------------------------------------------------------

function IndexB({ bal }: { bal: boolean }) {
  const ready = (r: Row) => r.account || (r.network && bal);
  const demand = (r: Row) =>
    !r.network ? (
      <span className="text-muted-foreground">—</span>
    ) : bal ? (
      <span className="inline-flex items-center gap-1.5 text-sm">
        <Mark done />
        Ready
      </span>
    ) : (
      <AddBalance />
    );
  const account = (r: Row) =>
    r.id === "github" ? (
      <span className="inline-flex items-center gap-1.5 text-sm">
        <Mark done />
        Included
      </span>
    ) : r.account ? (
      <span className="inline-flex items-center gap-1.5 text-sm">
        <Mark done />
        Connected
      </span>
    ) : (
      <Connect />
    );
  const rows = (list: Row[]) =>
    list.map((r) => (
      <TableRow key={r.id}>
        <TableCell className="py-3">
          <Name id={r.id} label={r.label} />
        </TableCell>
        {priceCells(r, false)}
        {planCells(r)}
        <TableCell className="border-l text-center">{demand(r)}</TableCell>
        <TableCell className="text-center">{account(r)}</TableCell>
      </TableRow>
    ));
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner clouds</h2>
        <BalancePill bal={bal} />
      </div>
      <Picker />
      <Table className="table-fixed tabular-nums">
        <colgroup>
          <col className="w-[25%]" />
          <col className="w-[9%]" />
          <col className="w-[22%]" />
          <col className="w-[16%]" />
          <col className="w-[14%]" />
          <col className="w-[14%]" />
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Provider</TableHead>
            <TableHead className="text-right">Per minute</TableHead>
            <TableHead className="pl-10">Plan</TableHead>
            <TableHead>Free</TableHead>
            <TableHead className="border-l text-center">On demand</TableHead>
            <TableHead className="text-center">Your account</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <Group title="Ready" cols={6}>
            {rows(ROWS.filter(ready))}
          </Group>
          <Group title="Not set up" cols={6}>
            {rows(ROWS.filter((r) => !ready(r)))}
          </Group>
        </TableBody>
      </Table>
    </div>
  );
}

// ---- C: On demand and Your accounts as two sections ---------------------------------------------

function IndexC({ bal }: { bal: boolean }) {
  const network = ROWS.filter((r) => r.network);
  const own = ROWS.filter((r) => r.account);
  const rest = ROWS.filter((r) => !r.account && !r.network);
  return (
    <>
      <div className="grid gap-3">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">On demand</h2>
          <span className="flex items-center gap-4">
            <BalancePill bal={bal} />
            {!bal && <AddBalance primary />}
          </span>
        </div>
        <Picker />
        <Table className="table-fixed tabular-nums">
          <colgroup>
            <col className="w-[30%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[34%]" />
            <col className="w-[16%]" />
          </colgroup>
          <TableHeader>
            <TableRow>
              <TableHead>Provider</TableHead>
              <TableHead className="text-right">Per minute</TableHead>
              <TableHead className="text-right">Per hour</TableHead>
              <TableHead className="pl-10">Billed</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {network.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="py-3">
                  <Name id={r.id} label={r.label} />
                </TableCell>
                {priceCells(r)}
                <TableCell className="pl-10 text-ink-2">Per second, from your balance</TableCell>
                <TableCell className="text-right">
                  {bal ? (
                    <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                      <Mark done />
                      Ready
                    </span>
                  ) : (
                    <span className="text-sm text-muted-foreground">Needs balance</span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className="grid gap-3">
        <h2 className="font-semibold">Your accounts</h2>
        <Table className="table-fixed tabular-nums">
          <colgroup>
            <col className="w-[30%]" />
            <col className="w-[10%]" />
            <col className="w-[27%]" />
            <col className="w-[17%]" />
            <col className="w-[16%]" />
          </colgroup>
          <TableHeader>
            <TableRow>
              <TableHead>Provider</TableHead>
              <TableHead className="text-right">Per minute</TableHead>
              <TableHead className="pl-10">Plan</TableHead>
              <TableHead>Free</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            <Group title="Connected" cols={5}>
              {own.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="py-3">
                    <Name id={r.id} label={r.label} />
                  </TableCell>
                  {priceCells(r, false)}
                  {planCells(r)}
                  <TableCell className="text-right">
                    <span className={cn(CHIP, "text-foreground")}>
                      <Mark done />
                      Connected
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </Group>
            <Group title="Not connected" cols={5}>
              {[...network.filter((r) => !r.account), ...rest].map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="py-3">
                    <Name id={r.id} label={r.label} />
                  </TableCell>
                  {priceCells(r, false)}
                  {planCells(r)}
                  <TableCell className="text-right">
                    <Connect />
                  </TableCell>
                </TableRow>
              ))}
            </Group>
          </TableBody>
        </Table>
      </div>
    </>
  );
}

// ---- provider page (Groundbox: on the network, no account of its own yet) ------------------------

function ProviderPage({ v, bal }: { v: Search["v"]; bal: boolean }) {
  const info = providerInfo("groundbox");
  const chip =
    bal || v === "c" ? (
      <span className={cn(CHIP, "text-foreground")}>
        <Mark done />
        Ready
      </span>
    ) : (
      <span className={cn(CHIP, "border-dashed text-muted-foreground")}>
        <Mark done={false} />
        Not set up
      </span>
    );
  return (
    <section className="grid gap-8">
      <span className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground">
        <ArrowLeftIcon aria-hidden className="size-4" />
        Providers
      </span>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 grow basis-md items-center gap-3.5">
          <ProviderMark provider="groundbox" className="size-12 rounded-[10px]" />
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl leading-tight font-bold tracking-[-0.01em]">{info.name}</h1>
              {v !== "c" && chip}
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
        <div className="grid max-w-3xl gap-8">
          {v === "a" && <ProviderA bal={bal} />}
          {v === "b" && <ProviderB bal={bal} />}
          {v === "c" && <ProviderC bal={bal} />}
          <Steps />
        </div>
      </div>
    </section>
  );
}

function Box({
  title,
  sub,
  children,
  quiet = false,
}: {
  title: ReactNode;
  sub: ReactNode;
  children: ReactNode;
  quiet?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-4 rounded-xl border p-4",
        quiet ? "border-dashed" : "bg-card",
      )}
    >
      <div className="grid gap-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-sm text-muted-foreground">{sub}</span>
      </div>
      {children}
    </div>
  );
}

function ProviderA({ bal }: { bal: boolean }) {
  return (
    <div className="grid gap-3">
      {bal ? (
        <Box title="Ready on demand" sub={<>Paid from your balance · {BALANCE}</>}>
          <Button>Add to Router</Button>
        </Box>
      ) : (
        <Box title="Add balance to run on Groundbox" sub="$0.003 a minute, billed per second">
          <AddBalance primary />
        </Box>
      )}
      <Box quiet title="Have a Groundbox account?" sub="Its plan and free minutes go first">
        <Connect />
      </Box>
    </div>
  );
}

function ProviderB({ bal }: { bal: boolean }) {
  const card = (props: {
    title: string;
    price: ReactNode;
    lines: string[];
    action: ReactNode;
    done?: boolean;
  }) => (
    <div className="grid content-between gap-4 rounded-xl border bg-card p-4">
      <div className="grid gap-2">
        <div className="flex items-center justify-between">
          <span className="font-medium">{props.title}</span>
          {props.done && (
            <span className={cn(CHIP, "text-foreground")}>
              <Mark done />
              Ready
            </span>
          )}
        </div>
        <span className="font-mono text-xl tabular-nums">{props.price}</span>
        <ul className="grid gap-1 text-sm text-muted-foreground">
          {props.lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </div>
      <div>{props.action}</div>
    </div>
  );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {card({
        title: "On demand",
        price: (
          <>
            $0.003<span className="text-sm text-muted-foreground"> /min</span>
          </>
        ),
        lines: [
          bal ? `From your balance · ${BALANCE}` : "From your balance · $0.00",
          "No Groundbox account",
        ],
        action: bal ? <Button size="sm">Add to Router</Button> : <AddBalance primary />,
        done: bal,
      })}
      {card({
        title: "Your Groundbox account",
        price: (
          <>
            $0.003<span className="text-sm text-muted-foreground"> /min</span>
          </>
        ),
        lines: ["Billed by Groundbox", "Your plan and free minutes"],
        action: <Connect />,
      })}
    </div>
  );
}

function ProviderC({ bal }: { bal: boolean }) {
  const row = (title: string, value: ReactNode, action: ReactNode) => (
    <div className="flex items-center justify-between gap-4 border-b py-3 last:border-b-0">
      <span className="grid gap-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-sm text-muted-foreground">{value}</span>
      </span>
      {action}
    </div>
  );
  return (
    <div className="grid gap-6">
      <div className="grid gap-1">
        <h2 className="font-semibold">On demand</h2>
        <div className="rounded-xl border bg-card px-4">
          {row(
            "From your balance",
            bal ? `${BALANCE} · $0.003 a minute` : "$0.00 · $0.003 a minute",
            bal ? (
              <span className={cn(CHIP, "text-foreground")}>
                <Mark done />
                Ready
              </span>
            ) : (
              <AddBalance primary />
            ),
          )}
        </div>
      </div>
      <div className="grid gap-1">
        <h2 className="font-semibold">Your account</h2>
        <div className="rounded-xl border bg-card px-4">
          {row("Groundbox GitHub App", "Not installed", <Connect />)}
        </div>
      </div>
    </div>
  );
}

function Steps() {
  return (
    <div className="grid gap-3">
      <h2 className="font-semibold">Set up</h2>
      <ol className="grid list-decimal gap-3 pl-5 text-sm marker:text-muted-foreground">
        <li>Add Groundbox to your runner order on the Router page.</li>
        <li>Add a relay job in front of the job, and run the job from its output.</li>
        <li>Its jobs show up here, with their cost, a minute after they finish.</li>
      </ol>
    </div>
  );
}

// ---- Router: one step per provider, its ways to pay in order -------------------------------------

function RouterPage() {
  const step = (
    id: string,
    cap: string,
    sources: { icon: ReactNode; text: string; note: string }[],
  ) => (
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
              <li key={s.text} className="flex items-center gap-2 text-sm">
                <span className="w-4 text-xs text-muted-foreground">{i + 1}</span>
                {s.icon}
                <span>{s.text}</span>
                <span className="text-muted-foreground">· {s.note}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </li>
  );
  const plan = <CheckIcon aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />;
  const wallet = <WalletIcon aria-hidden className="size-4 text-muted-foreground" />;
  return (
    <section className="grid max-w-3xl gap-6">
      <PageHeader title="Router" />
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner order</h2>
        <BalancePill bal />
      </div>
      <ol className="grid gap-2">
        {step("github", "While under 80% of free minutes", [])}
        {step("boat", "No cap", [
          { icon: plan, text: "Your Boat plan", note: "$20 of VM time, $6.40 left" },
          { icon: wallet, text: "Balance", note: "once the plan is used up" },
        ])}
        {step("groundbox", "While under $30 this month", [
          { icon: wallet, text: "Balance", note: "$0.003 a minute" },
        ])}
        {step("blacksmith", "No cap", [
          { icon: plan, text: "Your Blacksmith account", note: "billed by Blacksmith" },
        ])}
      </ol>
      <Link to="/router" className="text-sm text-muted-foreground underline">
        Today's Router page
      </Link>
    </section>
  );
}
