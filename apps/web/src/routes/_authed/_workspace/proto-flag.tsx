// PROTOTYPE ONLY (branch, no PR): direction 1 (ways as chips) with the `provider-api` flag off and
// on. Off, only subscriptions exist: no balance, no keys, no balance-only providers. Sample data.
// /proto-flag?flag=off|on|new&off=a|b&page=index|groundbox|router
import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckIcon,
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

/** off: flag off. on: flag on with a funded balance. new: flag on, nothing funded or added yet. */
type Flag = "off" | "on" | "new";
/** solid: round 3 (green fill). outline: no green. text: words, no pills. icons: icon trio. used: only what's in use. */
type ChipStyle = "solid" | "outline" | "text" | "icons" | "used";
const CHIP_STYLES: ChipStyle[] = ["solid", "outline", "text", "icons", "used"];
type Search = {
  flag: Flag;
  off: "a" | "b";
  page: "index" | "groundbox" | "router";
  chip: ChipStyle;
  busy: boolean;
};

export const Route = createFileRoute("/_authed/_workspace/proto-flag")({
  validateSearch: (s: Record<string, unknown>): Search => ({
    flag: s.flag === "off" || s.flag === "new" ? s.flag : "on",
    off: s.off === "a" ? "a" : "b",
    page: s.page === "groundbox" || s.page === "router" ? s.page : "index",
    chip: CHIP_STYLES.find((c) => c === s.chip) ?? "solid",
    busy: s.busy === true || s.busy === "1" || s.busy === 1,
  }),
  component: Proto,
});

type Way = "sub" | "key" | "bal";
const WAYS: Way[] = ["sub", "key", "bal"];
const WAY: Record<
  Way,
  { name: string; short: string; icon: typeof PlugIcon; act: string; billed: string }
> = {
  sub: {
    name: "Your subscription",
    short: "Subscription",
    icon: PlugIcon,
    act: "Install GitHub App",
    billed: "Billed by the provider",
  },
  key: {
    name: "Your API key",
    short: "Your key",
    icon: KeyRoundIcon,
    act: "Add key",
    billed: "Billed by the provider",
  },
  bal: {
    name: "RelayRunner balance",
    short: "Balance",
    icon: WalletIcon,
    act: "Add funds",
    billed: "Paid from your balance",
  },
};

type Row = { id: string; label: string; min: string; offers: Way[]; set: Way[] };

// Sample: the same workspace as round 2.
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

/** The rows as each flag state sees them. */
// A busy workspace: most providers connected and the balance in use almost everywhere.
const BUSY: Record<string, Way[]> = {
  groundbox: ["sub", "bal"],
  luxor: ["sub"],
  ubicloud: ["sub"],
  modal: ["key", "bal"],
};

function rowsFor(flag: Flag, busy = false): Row[] {
  if (busy && flag === "on") return ROWS.map((r) => ({ ...r, set: BUSY[r.id] ?? r.set }));
  if (flag === "off")
    // Only subscriptions exist; a provider with none drops off the list.
    return ROWS.map((r) => ({
      ...r,
      offers: r.offers.filter((w) => w === "sub"),
      set: r.set.filter((w) => w === "sub"),
    })).filter((r) => r.offers.length > 0);
  if (flag === "new")
    // The flag just turned on: nothing funded, no keys yet.
    return ROWS.map((r) => ({ ...r, set: r.set.filter((w) => w === "sub") }));
  return ROWS;
}

const ready = (r: Row) => r.set.length > 0;
const inOrder = (ways: Way[]) => WAYS.filter((w) => ways.includes(w));
const CHIP =
  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap";
const GREEN = "text-emerald-600 dark:text-emerald-400";

function Proto() {
  const { flag, off, page, chip, busy } = Route.useSearch();
  if (page === "router") return <RouterPage flag={flag} />;
  if (page === "groundbox") return <ProviderPage flag={flag} off={off} />;
  return (
    <section>
      <PageHeader title="Providers" />
      <Index flag={flag} off={off} chip={chip} busy={busy} />
    </section>
  );
}

function WayIcon({ way, className }: { way: Way; className?: string }) {
  const Icon = WAY[way].icon;
  return <Icon aria-hidden className={cn("size-4 shrink-0", className)} />;
}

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

function ReadyChip({ children = "Ready" }: { children?: ReactNode }) {
  return (
    <span className={cn(CHIP, "text-foreground")}>
      <CheckIcon aria-hidden className={cn("size-3.5", GREEN)} />
      {children}
    </span>
  );
}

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

/** The ways cell, in each chip style. */
function Ways({ row, style }: { row: Row; style: ChipStyle }) {
  const offered = inOrder(row.offers);
  const on = (w: Way) => row.set.includes(w);
  if (style === "solid")
    return (
      <span className="flex flex-wrap gap-1.5">
        {offered.map((w) => (
          <WayChip key={w} way={w} on={on(w)} />
        ))}
      </span>
    );
  if (style === "outline")
    return (
      <span className="flex flex-wrap gap-1.5">
        {offered.map((w) => (
          <span
            key={w}
            className={cn(
              CHIP,
              "gap-1",
              on(w) ? "text-foreground" : "border-dashed border-border/60 text-muted-foreground/60",
            )}
          >
            <WayIcon way={w} className="size-3.5" />
            {WAY[w].short}
          </span>
        ))}
      </span>
    );
  if (style === "text")
    return (
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
        {offered.map((w) => (
          <span
            key={w}
            className={cn(
              "inline-flex items-center gap-1.5",
              on(w) ? "text-foreground" : "text-muted-foreground/50",
            )}
          >
            <WayIcon way={w} className="size-3.5" />
            {WAY[w].short}
          </span>
        ))}
      </span>
    );
  if (style === "icons")
    return (
      <span className="flex items-center gap-3">
        {WAYS.map((w) => (
          <span
            key={w}
            title={WAY[w].name}
            className={cn(
              "inline-flex size-6 items-center justify-center",
              !row.offers.includes(w)
                ? "opacity-0"
                : on(w)
                  ? "text-foreground"
                  : "text-muted-foreground/35",
            )}
          >
            <WayIcon way={w} className="size-4" />
          </span>
        ))}
      </span>
    );
  // used: only what's in use, in order; what else it offers is a quiet count.
  const used = offered.filter(on);
  const more = offered.length - used.length;
  return (
    <span className="flex items-center gap-2 text-[13px]">
      {used.length > 0 ? (
        <span className="text-foreground">{used.map((w) => WAY[w].short).join(", then ")}</span>
      ) : (
        <span className="text-muted-foreground">
          {offered.map((w) => WAY[w].short).join(" or ")}
        </span>
      )}
      {used.length > 0 && more > 0 && (
        <span className="text-xs text-muted-foreground/70">+{more} more</span>
      )}
    </span>
  );
}

function WayButton({ way, primary }: { way: Way; primary?: boolean }) {
  return (
    <Button size="sm" variant={primary ? "default" : "outline"}>
      {WAY[way].act}
      {way === "sub" && <ArrowUpRightIcon aria-hidden />}
    </Button>
  );
}

function Balance({ flag }: { flag: Flag }) {
  if (flag === "off") return null;
  return flag === "new" ? (
    <span className="flex items-center gap-3">
      <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
        <WalletIcon aria-hidden className="size-4" />
        Balance <span className="font-mono text-foreground tabular-nums">$0.00</span>
      </span>
      <Button size="sm">Add funds</Button>
    </span>
  ) : (
    <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
      <WalletIcon aria-hidden className="size-4" />
      Balance <span className="font-mono text-foreground tabular-nums">$42.10</span>
    </span>
  );
}

// ---- Providers list ---------------------------------------------------------------------------

function Index({
  flag,
  off,
  chip,
  busy,
}: {
  flag: Flag;
  off: "a" | "b";
  chip: ChipStyle;
  busy: boolean;
}) {
  const rows = rowsFor(flag, busy);
  // The group header already says Ready; only the round 3 style repeats it on every row.
  const readyMark = chip === "solid";
  // Off, there's only one way, so variant B leaves the chips out: the table is today's.
  const chips = flag !== "off" || off === "a";
  const cols = chips ? 4 : 3;
  // The first way a not-set-up provider offers, in order; balance first once there are funds to
  // spend would be a different rule, so the button always offers the cheapest-to-try way.
  const action = (r: Row) => {
    const offered = inOrder(r.offers);
    const way = offered.includes("bal") ? "bal" : (offered[0] as Way);
    return <WayButton way={way} />;
  };
  const body = (list: Row[]) =>
    list.map((r) => (
      <TableRow key={r.id}>
        <TableCell className="py-3">
          <Name id={r.id} label={r.label} />
        </TableCell>
        <TableCell className="text-right font-mono text-[13px] whitespace-nowrap">
          {r.min}
        </TableCell>
        {chips && (
          <TableCell className="pl-10">
            <Ways row={r} style={chip} />
          </TableCell>
        )}
        <TableCell className="text-right">
          {ready(r) ? readyMark && <ReadyChip /> : action(r)}
        </TableCell>
      </TableRow>
    ));
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner clouds</h2>
        <Balance flag={flag} />
      </div>
      <Table className="table-fixed tabular-nums">
        <colgroup>
          {(chips
            ? ["w-[30%]", "w-[10%]", "w-[42%]", "w-[18%]"]
            : ["w-[50%]", "w-[12%]", "w-[38%]"]
          ).map((c, i) => (
            <col key={i} className={c} />
          ))}
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Provider</TableHead>
            <TableHead className="text-right">Per minute</TableHead>
            {chips && (
              <TableHead className="pl-10">
                {chip === "used" ? "Runs on" : "Ways to use it"}
              </TableHead>
            )}
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          <Group title="Ready" cols={cols}>
            {body(rows.filter(ready))}
          </Group>
          <Group title="Not set up" cols={cols}>
            {body(rows.filter((r) => !ready(r)))}
          </Group>
        </TableBody>
      </Table>
    </div>
  );
}

// ---- Groundbox page ---------------------------------------------------------------------------

function ProviderPage({ flag, off }: { flag: Flag; off: "a" | "b" }) {
  const info = providerInfo("groundbox");
  const r = rowsFor(flag).find((row) => row.id === "groundbox") as Row;
  const list = flag !== "off" || off === "a";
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
              {ready(r) ? (
                <ReadyChip />
              ) : (
                <span className={cn(CHIP, "border-dashed text-muted-foreground")}>
                  <CircleDashedIcon aria-hidden className="size-3.5" />
                  Not set up
                </span>
              )}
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
          {list ? (
            <div className="grid gap-2">
              <h2 className="font-semibold">Ways to use Groundbox</h2>
              <div className="rounded-xl border bg-card px-4">
                {inOrder(r.offers).map((w) => (
                  <div
                    key={w}
                    className="flex items-center justify-between gap-4 border-b py-3.5 last:border-b-0"
                  >
                    <span className="flex items-center gap-3">
                      <WayIcon
                        way={w}
                        className={r.set.includes(w) ? GREEN : "text-muted-foreground"}
                      />
                      <span className="grid gap-0.5">
                        <span className="font-medium">{WAY[w].name}</span>
                        <span className="text-sm text-muted-foreground">
                          {r.set.includes(w) && w === "bal"
                            ? "$0.003 a minute · $42.10 left"
                            : WAY[w].billed}
                        </span>
                      </span>
                    </span>
                    {r.set.includes(w) ? <ReadyChip>In use</ReadyChip> : <WayButton way={w} />}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            // Today's Connect box, unchanged.
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-4">
              <div className="grid gap-0.5">
                <span className="font-medium">Connect Groundbox</span>
                <span className="text-sm text-muted-foreground">
                  Install its GitHub App on your organization to start sending it jobs.
                </span>
              </div>
              <WayButton way="sub" primary />
            </div>
          )}
          <div className="grid gap-3">
            <h2 className="font-semibold">Set up</h2>
            <ol className="grid list-decimal gap-3 pl-5 text-sm marker:text-muted-foreground">
              <li>Add Groundbox to your runner order on the Router page.</li>
              <li>Add a relay job in front of the job, and run the job from its output.</li>
              <li>Its jobs show up here, with their cost, a minute after they finish.</li>
            </ol>
          </div>
        </div>
      </div>
    </section>
  );
}

// ---- Router -----------------------------------------------------------------------------------

function RouterPage({ flag }: { flag: Flag }) {
  const on = flag !== "off";
  const step = (id: string, cap: string, sources: { way: Way; note: string }[]) => {
    const only = sources.length === 1 ? sources[0] : undefined;
    return (
      <li className="flex items-start gap-3 rounded-xl border bg-card p-3">
        <GripVerticalIcon aria-hidden className="mt-1.5 size-4 text-muted-foreground" />
        <div className="grid min-w-0 grow gap-2">
          <div className="flex items-center justify-between gap-3">
            <Name id={id} />
            <span className="text-sm text-muted-foreground">{cap}</span>
          </div>
          {on && sources.length > 1 && (
            <ol className="ml-10 grid gap-1">
              {sources.map((s, i) => (
                <li key={s.way} className="flex items-center gap-2 text-sm">
                  <span className="w-4 text-xs text-muted-foreground">{i + 1}</span>
                  <WayIcon way={s.way} className={GREEN} />
                  <span>{WAY[s.way].name}</span>
                  <span className="text-muted-foreground">· {s.note}</span>
                </li>
              ))}
            </ol>
          )}
          {on && only && only.way !== "sub" && (
            <span className="ml-10 flex items-center gap-2 text-sm">
              <WayIcon way={only.way} className={GREEN} />
              {WAY[only.way].name}
              <span className="text-muted-foreground">· {only.note}</span>
            </span>
          )}
        </div>
      </li>
    );
  };
  return (
    <section className="grid max-w-3xl gap-6">
      <PageHeader title="Router" />
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Runner order</h2>
        <Balance flag={flag} />
      </div>
      <ol className="grid gap-2">
        {step("github", "While under 80% of free minutes", [])}
        {step("boat", "No cap", [
          { way: "sub", note: "$20 of VM time, $6.40 left" },
          { way: "bal", note: "once the plan is used up" },
        ])}
        {on &&
          step("groundbox", "While under $30 this month", [
            { way: "bal", note: "$0.003 a minute" },
          ])}
        {step("blacksmith", "No cap", [{ way: "sub", note: "billed by Blacksmith" }])}
      </ol>
    </section>
  );
}
