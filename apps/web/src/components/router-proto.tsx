// LOCAL DESIGN PROTOTYPE ONLY (not for commit): calmer Router order directions, `?proto=a|b|c|d|e`.
import {
  ChevronDownIcon,
  GripVerticalIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { ProviderMark } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Meter = {
  label?: string;
  used: number;
  total: number;
  cap?: number;
  text: string;
  at?: boolean;
};
type Step = {
  key: "github" | "machine" | "blacksmith" | "boat" | "groundbox";
  name: string;
  status?: { kind: "next" | "skipped"; text: string };
  rule: string; // when it passes jobs on, as the rule control reads
  meters: Meter[];
  note?: string; // a quiet fact line, no explainer
  live?: string;
};

const STEPS: Step[] = [
  {
    key: "github",
    name: "GitHub-hosted",
    status: { kind: "skipped", text: "Skipped until Jan 1" },
    rule: "Until 1,600 min",
    meters: [{ used: 1640, total: 2000, cap: 1600, text: "1,640 / 1,600 min", at: true }],
  },
  {
    key: "machine",
    name: "Self-hosted",
    status: { kind: "next", text: "Next job" },
    rule: "Personal and shared",
    meters: [],
    live: "3 machines · 5 of 8 slots free",
  },
  {
    key: "blacksmith",
    name: "Blacksmith",
    rule: "Until 2,700 free min",
    meters: [{ used: 2140, total: 3000, cap: 2700, text: "2,140 / 2,700 min" }],
  },
  {
    key: "boat",
    name: "Boat",
    rule: "Until $50 / month",
    meters: [{ used: 41.6, total: 50, cap: 50, text: "$41.60 / $50" }],
  },
  {
    key: "groundbox",
    name: "Groundbox",
    rule: "Until 2,700 free min",
    meters: [{ used: 1260, total: 3000, cap: 2700, text: "1,260 / 2,700 min" }],
  },
  {
    key: "github",
    name: "GitHub-hosted",
    rule: "No cap",
    meters: [],
    note: "$0.67 billed this month",
  },
];

const pct = (n: number, of: number) => Math.min(100, (n / of) * 100);

/** One thin bar: fill against the cap (cap = full width), amber only when the cap is reached. */
function Bar({ m, className }: { m: Meter; className?: string }) {
  const of = m.cap ?? m.total;
  return (
    <div className={cn("relative h-1 overflow-hidden rounded-full bg-border", className)}>
      <div
        className={cn(
          "absolute inset-y-0 left-0 rounded-full",
          m.at ? "bg-[var(--rr-run)]" : "bg-muted-foreground/70",
        )}
        style={{ width: `${pct(m.used, of)}%` }}
      />
    </div>
  );
}

function Rule({ text, edit, quiet }: { text: string; edit: boolean; quiet?: boolean }) {
  if (!edit)
    return <span className="text-[13px] whitespace-nowrap text-muted-foreground">{text}</span>;
  if (quiet)
    return (
      <button
        type="button"
        className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[13px] text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        {text}
        <ChevronDownIcon className="size-3.5 opacity-60" />
      </button>
    );
  return (
    <Button variant="outline" size="xs" className="font-normal">
      {text}
      <ChevronDownIcon className="opacity-60" />
    </Button>
  );
}

function StatusTag({ s }: { s: Step["status"] }) {
  if (!s) return null;
  return s.kind === "next" ? (
    <span className="whitespace-nowrap rounded-full border border-go-edge bg-go-soft px-1.5 text-[11px] font-semibold text-go">
      {s.text}
    </span>
  ) : (
    <span className="text-xs whitespace-nowrap text-[var(--rr-run)]">{s.text}</span>
  );
}

function Shell({
  above,
  below,
  aside,
  children,
}: {
  above?: ReactNode;
  below?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-start gap-6">
        <div className="grid min-w-0 flex-[1_1_480px] gap-1.5">
          {above}
          {children}
          {below && <div className="mt-4 grid">{below}</div>}
        </div>
        {aside}
      </div>
    </div>
  );
}

function AddRunner() {
  return (
    <Button variant="ghost" size="sm" className="mt-1 justify-self-start text-muted-foreground">
      <PlusIcon aria-hidden />
      Add runner
    </Button>
  );
}

/** Self-hosted capacity: one square per job slot, grouped by machine; filled = running a job. */
const MACHINES = [
  { name: "atticus-mbp", slots: 4, busy: 2 },
  { name: "mac-mini", slots: 2, busy: 1 },
  { name: "linux-box", slots: 2, busy: 0 },
];
function Slots({ short }: { short?: boolean }) {
  const total = MACHINES.reduce((a, m) => a + m.slots, 0);
  const busy = MACHINES.reduce((a, m) => a + m.busy, 0);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div
        className="flex items-center gap-1.5"
        role="img"
        aria-label={`${busy} of ${total} slots running jobs`}
      >
        {MACHINES.map((m) => (
          <div key={m.name} title={m.name} className="flex gap-[2px]">
            {Array.from({ length: m.slots }, (_, i) => (
              <span
                key={i}
                className={cn(
                  "size-2 rounded-[2px]",
                  i < m.busy ? "bg-go" : "border border-muted-foreground/50",
                )}
              />
            ))}
          </div>
        ))}
      </div>
      <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
        {short ? `${total - busy} free` : `${total - busy} of ${total} free`}
      </span>
    </div>
  );
}

/* A · One list: every step is a row in one card; the cap is the row's rule, no text between. */
function OneList() {
  return (
    <>
      <ol className="divide-y rounded-lg border bg-card">
        {STEPS.map((s, i) => (
          <li key={i} className={cn("grid gap-2 px-3 py-2.5", i === 0 && "bg-muted/20")}>
            <div className="flex items-center gap-2.5">
              <GripVerticalIcon className="size-4 text-[var(--rr-idle)]" />
              <ProviderMark provider={s.key} />
              <span className="text-sm font-medium whitespace-nowrap">{s.name}</span>
              <StatusTag s={s.status} />
              <div className="ml-auto flex items-center gap-1">
                <Rule text={s.rule} edit quiet />
                <Button size="icon-xs" variant="ghost">
                  <MoreHorizontalIcon />
                </Button>
              </div>
            </div>
            {(s.meters.length > 0 || s.live || s.note) && (
              <div className="grid gap-1.5 pl-[58px]">
                {s.meters[0] ? (
                  <div className="grid max-w-md grid-cols-[1fr_auto] items-center gap-3">
                    <Bar m={s.meters[0]} />
                    <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                      {s.meters[0].text}
                    </span>
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">{s.live ?? s.note}</span>
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
      <AddRunner />
    </>
  );
}

/* B · Columns: a table — Runner | Passes jobs on | This month — so meters line up as one chart. */
function Columns({ edit }: { edit: boolean }) {
  return (
    <>
      <div className="overflow-hidden rounded-lg border bg-card">
        <div className="grid grid-cols-[1.25rem_minmax(8rem,1fr)_9.5rem_minmax(7rem,11rem)_1.5rem] items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground">
          <span />
          <span>Runner</span>
          <span>Takes jobs</span>
          <span>This month</span>
          <span />
        </div>
        <ol className="divide-y">
          {STEPS.map((s, i) => (
            <li key={i} className="grid">
              <div className="grid grid-cols-[1.25rem_minmax(8rem,1fr)_9.5rem_minmax(7rem,11rem)_1.5rem] items-center gap-3 px-3 py-2.5">
                {edit ? (
                  <GripVerticalIcon className="size-4 text-[var(--rr-idle)]" />
                ) : (
                  <span className="text-center font-mono text-xs text-muted-foreground">
                    {i + 1}
                  </span>
                )}
                <div className="flex min-w-0 items-center gap-2.5">
                  <ProviderMark provider={s.key} />
                  <div className="grid min-w-0">
                    <span className="text-sm font-medium whitespace-nowrap">{s.name}</span>
                    {s.status && (
                      <span
                        className={cn(
                          "text-[11.5px] whitespace-nowrap",
                          s.status.kind === "next" ? "text-go" : "text-[var(--rr-run)]",
                        )}
                      >
                        {s.status.text}
                      </span>
                    )}
                  </div>
                </div>
                <div>
                  <Rule text={s.rule} edit={edit} quiet />
                </div>
                <div className="min-w-0">
                  {s.meters[0] ? (
                    <div className="flex items-center gap-2">
                      <Bar m={s.meters[0]} className="flex-1" />
                      <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                        {s.meters[0].text}
                      </span>
                    </div>
                  ) : s.key === "machine" ? (
                    <Slots />
                  ) : (
                    <span className="text-xs text-muted-foreground">{s.live ?? s.note}</span>
                  )}
                </div>
                {edit ? (
                  <Button size="icon-xs" variant="ghost">
                    <MoreHorizontalIcon />
                  </Button>
                ) : (
                  <span />
                )}
              </div>
            </li>
          ))}
        </ol>
      </div>
      {edit && <AddRunner />}
    </>
  );
}

/* C · Rail: one vertical line with numbered stops; the hand-off rule sits on the rail. */
function Rail() {
  return (
    <>
      <ol className="relative grid">
        <span aria-hidden className="absolute top-4 bottom-4 left-[11px] w-px bg-border" />
        {STEPS.map((s, i) => (
          <li key={i} className="relative grid grid-cols-[24px_1fr] gap-3 py-2.5">
            <span
              className={cn(
                "relative z-10 mt-0.5 flex size-6 items-center justify-center rounded-full border bg-background font-mono text-[11px]",
                s.status?.kind === "next" && "border-go-edge text-go",
                s.status?.kind === "skipped" && "border-dashed text-muted-foreground",
              )}
            >
              {i + 1}
            </span>
            <div className="grid gap-1.5">
              <div className="flex items-center gap-2.5">
                <ProviderMark provider={s.key} />
                <span className="text-sm font-medium whitespace-nowrap">{s.name}</span>
                <StatusTag s={s.status} />
                <div className="ml-auto flex items-center gap-1">
                  <Rule text={s.rule} edit quiet />
                  <Button size="icon-xs" variant="ghost">
                    <MoreHorizontalIcon />
                  </Button>
                </div>
              </div>
              {s.meters[0] ? (
                <div className="grid max-w-md grid-cols-[1fr_7.5rem] items-center gap-2 pl-[30px]">
                  <Bar m={s.meters[0]} />
                  <span className="text-right font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                    {s.meters[0].text}
                  </span>
                </div>
              ) : (
                <span className="pl-[30px] text-xs text-muted-foreground">{s.live ?? s.note}</span>
              )}
            </div>
          </li>
        ))}
      </ol>
      <AddRunner />
    </>
  );
}

/* E · Fuel strip: compact step tiles in a row-list; the meter is the tile's own background. */
function Tiles() {
  return (
    <>
      <ol className="grid gap-1.5">
        {STEPS.map((s, i) => {
          const m = s.meters[0];
          const fill = m ? pct(m.used, m.cap ?? m.total) : 0;
          return (
            <li
              key={i}
              className={cn(
                "relative overflow-hidden rounded-md border bg-card",
                s.status?.kind === "skipped" && "border-dashed bg-transparent",
              )}
            >
              {m && (
                <>
                  <span
                    aria-hidden
                    className="absolute inset-y-0 left-0 bg-foreground/[0.05]"
                    style={{ width: `${fill}%` }}
                  />
                  <span
                    aria-hidden
                    className="absolute bottom-0 left-0 h-0.5 bg-muted-foreground/60"
                    style={{ width: `${fill}%` }}
                  />
                </>
              )}
              <div className="relative flex items-center gap-2.5 px-3 py-2">
                <span className="w-4 text-center font-mono text-[11px] text-muted-foreground">
                  {i + 1}
                </span>
                <ProviderMark provider={s.key} />
                <span className="text-sm font-medium whitespace-nowrap">{s.name}</span>
                <StatusTag s={s.status} />
                <span className="ml-auto font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                  {m ? m.text : (s.live ?? s.note)}
                </span>
                <span className="mx-1 h-4 w-px bg-border" />
                <Rule text={s.rule} edit quiet />
              </div>
            </li>
          );
        })}
      </ol>
      <AddRunner />
    </>
  );
}

/* ---------- Round 3: make spend caps obvious (built on B) ---------- */
type Spend = {
  key: Step["key"];
  name: string;
  status?: Step["status"];
  free?: { total: number; label: string }; // a free allowance before billing starts
  cap: "free" | "usd" | "none" | "machines";
  capUsd?: number;
  used?: number; // minutes (free-tier) this month
  spent?: number; // dollars billed this month
  price?: string;
  live?: string;
};
const SPEND: Spend[] = [
  {
    key: "github",
    name: "GitHub-hosted",
    status: { kind: "skipped", text: "Skipped until Jan 1" },
    free: { total: 2000, label: "2,000 included min" },
    cap: "free",
    used: 1640,
  },
  {
    key: "machine",
    name: "Self-hosted",
    status: { kind: "next", text: "Next job" },
    cap: "machines",
    live: "3 machines · 5 of 8 slots free",
  },
  {
    key: "blacksmith",
    name: "Blacksmith",
    free: { total: 3000, label: "3,000 free min" },
    cap: "none",
    used: 3240,
    spent: 0.96,
    price: "$0.004/min",
  },
  { key: "boat", name: "Boat", cap: "usd", capUsd: 50, spent: 41.6, price: "$0.036/h" },
  {
    key: "groundbox",
    name: "Groundbox",
    free: { total: 3000, label: "3,000 free min" },
    cap: "free",
    used: 1260,
  },
  { key: "github", name: "GitHub-hosted", cap: "none", spent: 0.67, price: "$0.008/min" },
];
const n = (x: number) => x.toLocaleString("en-US");
const usd = (x: number) => `$${x.toFixed(2)}`;
const GRID = "grid-cols-[1.25rem_minmax(8rem,1fr)_9.5rem_minmax(7rem,11rem)_1.5rem]";

function NameCell({ s }: { s: Spend }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <ProviderMark provider={s.key} />
      <div className="grid min-w-0">
        <span className="text-sm font-medium whitespace-nowrap">{s.name}</span>
        {s.status && (
          <span
            className={cn(
              "text-[11.5px] whitespace-nowrap",
              s.status.kind === "next" ? "text-go" : "text-[var(--rr-run)]",
            )}
          >
            {s.status.text}
          </span>
        )}
      </div>
    </div>
  );
}

/** Free part solid, billed part hatched; open-ended (fading) when nothing caps it. */
function FreePaidBar({ s }: { s: Spend }) {
  const free = s.free?.total ?? 0;
  const used = s.used ?? 0;
  if (!s.free) {
    const of = s.capUsd ?? 0;
    return of ? (
      <div className="relative h-1 flex-1 overflow-hidden rounded-full bg-border">
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-muted-foreground/70"
          style={{ width: `${pct(s.spent ?? 0, of)}%` }}
        />
      </div>
    ) : null;
  }
  const paidRoom = s.cap === "none" ? 0.35 : 0; // share of the bar drawn for billed use
  const freeW = 100 * (1 - paidRoom);
  const usedFree = Math.min(used, free);
  const over = Math.max(0, used - free);
  return (
    <div className="relative flex h-1 flex-1 rounded-full">
      <div
        className="relative h-full overflow-hidden rounded-l-full bg-border"
        style={{ width: `${freeW}%` }}
      >
        <div
          className={cn(
            "absolute inset-y-0 left-0",
            s.cap === "free" && used >= free * 0.8
              ? "bg-[var(--rr-run)]"
              : "bg-muted-foreground/70",
          )}
          style={{ width: `${pct(usedFree, s.cap === "free" ? free * 0.8 : free)}%` }}
        />
      </div>
      {paidRoom > 0 && (
        <div
          className="relative h-full rounded-r-full"
          style={{
            width: `${100 - freeW}%`,
            background:
              "repeating-linear-gradient(135deg, var(--border) 0 3px, transparent 3px 6px)",
            maskImage: "linear-gradient(to right, black 40%, transparent)",
          }}
        >
          <div
            className="absolute inset-y-0 left-0 bg-[var(--rr-run)]"
            style={{ width: `${Math.min(100, (over / free) * 300)}%` }}
          />
        </div>
      )}
    </div>
  );
}

function capLabel(s: Spend) {
  if (s.cap === "machines") return "Personal and shared";
  if (s.cap === "usd") return `Up to $${s.capUsd} / month`;
  if (s.cap === "free") return s.key === "github" ? "Included min only" : "Free min only";
  return "No cap";
}

/* F · Spend cap column: its own column, "Set cap" where a runner can bill without one. */
function SpendColumn() {
  const G = "grid-cols-[1.25rem_minmax(8rem,1fr)_8rem_minmax(7rem,10rem)_8rem_1.5rem]";
  return (
    <>
      <div className="overflow-hidden rounded-lg border bg-card">
        <div
          className={cn(
            "grid items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground",
            G,
          )}
        >
          <span />
          <span>Runner</span>
          <span>Free each month</span>
          <span>This month</span>
          <span>Spend cap</span>
          <span />
        </div>
        <ol className="divide-y">
          {SPEND.map((s, i) => (
            <li key={i} className={cn("grid items-center gap-3 px-3 py-2.5", G)}>
              <GripVerticalIcon className="size-4 text-[var(--rr-idle)]" />
              <NameCell s={s} />
              <span className="text-[13px] whitespace-nowrap text-muted-foreground">
                {s.free ? n(s.free.total) + " min" : s.cap === "machines" ? "Your machines" : "—"}
              </span>
              <div className="flex min-w-0 items-center gap-2">
                {s.cap === "machines" ? (
                  <Slots />
                ) : s.free ? (
                  <>
                    <Bar
                      m={{
                        used: Math.min(s.used ?? 0, s.free.total),
                        total: s.free.total,
                        text: "",
                        at: s.cap === "free" && (s.used ?? 0) >= s.free.total * 0.8,
                      }}
                      className="flex-1"
                    />
                    <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                      {s.spent ? `${usd(s.spent)} billed` : n(s.used ?? 0)}
                    </span>
                  </>
                ) : (
                  <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                    {usd(s.spent ?? 0)} billed
                  </span>
                )}
              </div>
              <div>
                {s.cap === "none" ? (
                  <Button variant="outline" size="xs" className="border-dashed font-normal">
                    <PlusIcon />
                    Set cap
                  </Button>
                ) : s.cap === "machines" ? (
                  <span className="text-[13px] text-muted-foreground">—</span>
                ) : (
                  <Rule text={s.cap === "usd" ? `$${s.capUsd} / month` : "Free only"} edit quiet />
                )}
              </div>
              <Button size="icon-xs" variant="ghost">
                <MoreHorizontalIcon />
              </Button>
            </li>
          ))}
        </ol>
      </div>
      <AddRunner />
    </>
  );
}

/* G · Paid zone on the meter: the bar shows where free ends and billing begins. */
function PaidZone() {
  return (
    <>
      <div className="overflow-hidden rounded-lg border bg-card">
        <div
          className={cn(
            "grid items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground",
            GRID,
          )}
        >
          <span />
          <span>Runner</span>
          <span>Takes jobs</span>
          <span>This month</span>
          <span />
        </div>
        <ol className="divide-y">
          {SPEND.map((s, i) => (
            <li key={i} className={cn("grid items-center gap-3 px-3 py-2.5", GRID)}>
              <GripVerticalIcon className="size-4 text-[var(--rr-idle)]" />
              <NameCell s={s} />
              <div>
                {s.cap === "none" && s.free ? (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[13px] whitespace-nowrap text-foreground underline decoration-dashed decoration-muted-foreground/60 underline-offset-4 hover:bg-accent"
                  >
                    Free, then billed
                    <ChevronDownIcon className="size-3.5 opacity-60" />
                  </button>
                ) : (
                  <Rule
                    text={
                      s.cap === "free"
                        ? s.key === "github"
                          ? "Until 1,600 min"
                          : "Until 2,700 free min"
                        : capLabel(s)
                    }
                    edit
                    quiet
                  />
                )}
              </div>
              <div className="grid min-w-0 gap-1">
                {s.cap === "machines" ? (
                  <Slots />
                ) : s.free || s.capUsd ? (
                  <>
                    <FreePaidBar s={s} />
                    <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                      {s.cap === "none"
                        ? `${n(s.free!.total)} free · ${usd(s.spent ?? 0)} billed`
                        : s.cap === "usd"
                          ? `${usd(s.spent ?? 0)} / $${s.capUsd}`
                          : `${n(s.used ?? 0)} / ${n(s.free!.total * 0.9)} min`
                              .replace("2,700 min", "2,700 min")
                              .replace(n(2000 * 0.9), "1,600")}
                    </span>
                  </>
                ) : (
                  <span className="text-xs whitespace-nowrap text-muted-foreground">
                    {usd(s.spent ?? 0)} billed · no cap
                  </span>
                )}
              </div>
              <Button size="icon-xs" variant="ghost">
                <MoreHorizontalIcon />
              </Button>
            </li>
          ))}
        </ol>
      </div>
      <AddRunner />
    </>
  );
}

/* H · Two-part rule: free allowance, then a separate "then" choice for billed use. */
function TwoPart() {
  const G = "grid-cols-[1.25rem_minmax(8rem,1fr)_minmax(11rem,13rem)_minmax(7rem,10rem)_1.5rem]";
  return (
    <>
      <div className="overflow-hidden rounded-lg border bg-card">
        <div
          className={cn(
            "grid items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground",
            G,
          )}
        >
          <span />
          <span>Runner</span>
          <span>Takes jobs</span>
          <span>This month</span>
          <span />
        </div>
        <ol className="divide-y">
          {SPEND.map((s, i) => (
            <li key={i} className={cn("grid items-center gap-3 px-3 py-2.5", G)}>
              <GripVerticalIcon className="size-4 text-[var(--rr-idle)]" />
              <NameCell s={s} />
              <div className="flex flex-wrap items-center gap-x-1 text-[13px] whitespace-nowrap text-muted-foreground">
                {s.cap === "machines" ? (
                  <Rule text="Personal and shared" edit quiet />
                ) : s.free ? (
                  <>
                    <span>{s.key === "github" ? "Included min," : "Free min,"}</span>
                    <button
                      type="button"
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5",
                        s.cap === "none"
                          ? "border-[var(--rr-run-edge)] text-foreground"
                          : "border-transparent hover:bg-accent",
                      )}
                    >
                      {s.cap === "none" ? "then no cap" : "then stop"}
                      <ChevronDownIcon className="size-3.5 opacity-60" />
                    </button>
                  </>
                ) : (
                  <>
                    <span>Billed,</span>
                    <button
                      type="button"
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5",
                        s.cap === "none"
                          ? "border-[var(--rr-run-edge)] text-foreground"
                          : "border-transparent hover:bg-accent",
                      )}
                    >
                      {s.cap === "none" ? "no cap" : `up to $${s.capUsd} / mo`}
                      <ChevronDownIcon className="size-3.5 opacity-60" />
                    </button>
                  </>
                )}
              </div>
              <div className="flex min-w-0 items-center gap-2">
                {s.cap === "machines" ? (
                  <Slots short />
                ) : (
                  <>
                    {(s.free || s.capUsd) && <FreePaidBar s={s} />}
                    <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                      {s.spent ? usd(s.spent) : `${n(s.used ?? 0)} min`}
                    </span>
                  </>
                )}
              </div>
              <Button size="icon-xs" variant="ghost">
                <MoreHorizontalIcon />
              </Button>
            </li>
          ))}
        </ol>
      </div>
      <AddRunner />
    </>
  );
}

/* I · The cap menu, open on Blacksmith: what happens after the free minutes, priced. */
function CapMenu() {
  return (
    <div className="relative">
      <Columns edit />
      <div className="absolute top-[196px] left-[200px] z-20 w-80 rounded-md border bg-popover p-1 text-popover-foreground shadow-md">
        <div className="px-2 py-1.5 text-xs text-muted-foreground">
          After Blacksmith’s 3,000 free min
        </div>
        {[
          { t: "Stop at the free minutes", d: "Jobs move to the next step", on: false },
          { t: "Keep going, up to a monthly amount", d: "", on: true, input: true },
          { t: "Keep going with no cap", d: "Billed $0.004/min by Blacksmith", on: false },
        ].map((o) => (
          <div
            key={o.t}
            className={cn(
              "grid grid-cols-[1rem_1fr] gap-2 rounded-sm px-2 py-2",
              o.on && "bg-accent",
            )}
          >
            <span
              className={cn(
                "mt-0.5 size-3.5 rounded-full border",
                o.on && "border-[5px] border-go",
              )}
            />
            <div className="grid gap-1">
              <span className="text-sm">{o.t}</span>
              {o.d && <span className="text-xs text-muted-foreground">{o.d}</span>}
              {o.input && (
                <div className="flex items-center gap-2">
                  <span className="flex h-7 w-24 items-center rounded-md border bg-background px-2 text-sm">
                    $ 20
                  </span>
                  <span className="text-xs text-muted-foreground">a month past free</span>
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------- Round 4: one spend cap per step, $0 = included only ---------- */
type Cap = {
  key: Step["key"];
  name: string;
  status?: Step["status"];
  included?: number;
  used?: number;
  spent?: number;
  cap: number | null | "free";
};
const CAPS: Cap[] = [
  { key: "github", name: "GitHub-hosted", included: 2000, used: 1640, cap: 0 },
  { key: "machine", name: "Self-hosted", status: { kind: "next", text: "Next job" }, cap: "free" },
  { key: "blacksmith", name: "Blacksmith", included: 3000, used: 3000, spent: 4.2, cap: 10 },
  { key: "boat", name: "Boat", spent: 41.6, cap: 50 },
  { key: "namespace" as Step["key"], name: "Namespace", spent: 12.4, cap: null },
  { key: "berrybox" as Step["key"], name: "BerryBox", spent: 3.1, cap: null },
  { key: "github", name: "GitHub-hosted", included: 2000, used: 2000, spent: 0.67, cap: null },
];
const HATCH = "repeating-linear-gradient(135deg, var(--border) 0 3px, transparent 3px 6px)";

/** Included minutes first, then dollars up to the cap: one bar split where billing starts. */
function CapMeter({ c }: { c: Cap }) {
  const hasFree = !!c.included;
  const billable = c.cap !== 0;
  const freeW = !hasFree ? 0 : billable ? 55 : 100;
  const freeFill = hasFree ? pct(c.used ?? 0, c.included!) : 0;
  const paidFill =
    typeof c.cap === "number" && c.cap > 0
      ? pct(c.spent ?? 0, c.cap)
      : c.cap === null && c.spent
        ? 18
        : 0;
  return (
    <div className="flex h-1 flex-1 items-center gap-[3px]">
      {hasFree && (
        <div
          className="relative h-full overflow-hidden rounded-full bg-border"
          style={{ width: `${freeW}%` }}
        >
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-muted-foreground/70"
            style={{ width: `${freeFill}%` }}
          />
        </div>
      )}
      {billable && (
        <div
          className="relative h-full flex-1 overflow-hidden rounded-full"
          style={
            c.cap === null
              ? {
                  background: HATCH,
                  maskImage: "linear-gradient(to right, black 30%, transparent)",
                }
              : { background: "var(--border)" }
          }
        >
          <div
            className={cn(
              "absolute inset-y-0 left-0 rounded-full",
              paidFill >= 90 ? "bg-[var(--rr-run)]" : "bg-foreground/80",
            )}
            style={{ width: `${paidFill}%` }}
          />
        </div>
      )}
    </div>
  );
}

function monthText(c: Cap) {
  if (c.spent && c.spent > 0) return `${usd(c.spent)} spent`;
  if (c.included) return `${n(c.used ?? 0)} / ${n(c.included)} min`;
  return "$0 spent";
}

function SpendCaps({ menu }: { menu?: boolean }) {
  const G = "grid-cols-[1.25rem_minmax(8rem,1fr)_minmax(9rem,13rem)_7.5rem_1.5rem]";
  return (
    <div className="relative grid gap-1.5">
      <div className="overflow-hidden rounded-lg border bg-card">
        <div
          className={cn(
            "grid items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground",
            G,
          )}
        >
          <span />
          <span>Runner</span>
          <span>This month</span>
          <span>Spend cap</span>
          <span />
        </div>
        <ol className="divide-y">
          {CAPS.map((c, i) => (
            <li key={i} className={cn("grid items-center gap-3 px-3 py-2.5", G)}>
              <GripVerticalIcon className="size-4 text-[var(--rr-idle)]" />
              <NameCell s={{ key: c.key, name: c.name, status: c.status, cap: "none" }} />
              <div className="flex min-w-0 items-center gap-2">
                {c.cap === "free" ? (
                  <Slots />
                ) : (
                  <>
                    <CapMeter c={c} />
                    <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                      {monthText(c)}
                    </span>
                  </>
                )}
              </div>
              <div>
                {c.cap === "free" ? (
                  <span className="px-1.5 text-[13px] text-muted-foreground">Free</span>
                ) : c.cap === null ? (
                  <Button variant="outline" size="xs" className="border-dashed font-normal">
                    <PlusIcon />
                    Set cap
                  </Button>
                ) : (
                  <Rule text={`$${c.cap} / month`} edit quiet />
                )}
              </div>
              <Button size="icon-xs" variant="ghost">
                <MoreHorizontalIcon />
              </Button>
            </li>
          ))}
        </ol>
      </div>
      <AddRunner />
      {menu && (
        <div className="absolute top-[196px] right-[30px] z-20 w-72 rounded-md border bg-popover p-3 text-popover-foreground shadow-md">
          <div className="grid gap-3">
            <div className="grid gap-1">
              <span className="text-sm font-medium">Blacksmith spend cap</span>
              <span className="text-xs text-muted-foreground">
                After 3,000 included min · $0.004/min
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="flex h-8 flex-1 items-center rounded-md border bg-background px-2.5 text-sm">
                $ 10
              </span>
              <span className="text-xs text-muted-foreground">a month</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {["$0", "$10", "$50", "No cap"].map((v) => (
                <span
                  key={v}
                  className={cn(
                    "rounded-md border px-2 py-0.5 text-xs",
                    v === "$10" ? "border-go-edge bg-go-soft text-go" : "text-muted-foreground",
                  )}
                >
                  {v}
                </span>
              ))}
            </div>
            <span className="text-xs text-muted-foreground">$0 stops at the included minutes.</span>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------- Round 5: pay-as-you-go runners with no included usage and no cap ---------- */
type Run5 = {
  key: string;
  name: string;
  status?: Step["status"];
  included?: number; // minutes
  used?: number;
  spent: number; // dollars past included, this month
  cap: number | null | "free";
  pace?: number; // projected dollars by month end
};
const R5: Run5[] = [
  { key: "github", name: "GitHub-hosted", included: 2000, used: 1640, spent: 0, cap: 0 },
  {
    key: "machine",
    name: "Self-hosted",
    status: { kind: "next", text: "Next job" },
    spent: 0,
    cap: "free",
  },
  {
    key: "blacksmith",
    name: "Blacksmith",
    included: 3000,
    used: 3000,
    spent: 4.2,
    cap: 10,
    pace: 9.1,
  },
  { key: "boat", name: "Boat", spent: 41.6, cap: 50, pace: 62 },
  { key: "namespace", name: "Namespace", spent: 12.4, cap: null, pace: 31 },
  { key: "berrybox", name: "BerryBox", spent: 3.1, cap: null, pace: 7.5 },
  {
    key: "github",
    name: "GitHub-hosted",
    included: 2000,
    used: 2000,
    spent: 0.67,
    cap: null,
    pace: 1.6,
  },
];
const G5 = "grid-cols-[1.25rem_minmax(8rem,1fr)_minmax(10rem,14rem)_7rem_1.5rem]";

function Track({ fill, warn, className }: { fill: number; warn?: boolean; className?: string }) {
  return (
    <div className={cn("relative h-1 overflow-hidden rounded-full bg-border", className)}>
      <div
        className={cn(
          "absolute inset-y-0 left-0 rounded-full",
          warn ? "bg-[var(--rr-run)]" : "bg-muted-foreground/70",
        )}
        style={{ width: `${Math.min(100, fill)}%` }}
      />
    </div>
  );
}

function Table5({ cell }: { cell: (r: Run5) => ReactNode }) {
  return (
    <>
      <div className="overflow-hidden rounded-lg border bg-card">
        <div
          className={cn(
            "grid items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground",
            G5,
          )}
        >
          <span />
          <span>Runner</span>
          <span>This month</span>
          <span>Spend cap</span>
          <span />
        </div>
        <ol className="divide-y">
          {R5.map((r, i) => (
            <li key={i} className={cn("grid items-center gap-3 px-3 py-2.5", G5)}>
              <GripVerticalIcon className="size-4 text-[var(--rr-idle)]" />
              <NameCell
                s={{ key: r.key as Step["key"], name: r.name, status: r.status, cap: "none" }}
              />
              <div className="flex min-w-0 items-center gap-2">
                {r.cap === "free" ? <Slots /> : cell(r)}
              </div>
              <div>
                {r.cap === "free" ? (
                  <span className="px-1.5 text-[13px] text-muted-foreground">Free</span>
                ) : r.cap === null ? (
                  <Button variant="outline" size="xs" className="border-dashed font-normal">
                    <PlusIcon />
                    Set cap
                  </Button>
                ) : (
                  <Rule text={`$${r.cap} / month`} edit quiet />
                )}
              </div>
              <Button size="icon-xs" variant="ghost">
                <MoreHorizontalIcon />
              </Button>
            </li>
          ))}
        </ol>
      </div>
      <AddRunner />
    </>
  );
}

const mono = "font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums";

/* L · A bar only where there's a bound: included minutes or a cap. Unbounded spend is a number. */
function BoundedOnly() {
  return (
    <Table5
      cell={(r) => {
        const inIncluded = r.included && r.spent === 0;
        if (inIncluded) {
          return (
            <>
              <Track fill={pct(r.used ?? 0, r.included!)} className="flex-1" />
              <span className={mono}>{`${n(r.used ?? 0)} / ${n(r.included!)} min`}</span>
            </>
          );
        }
        if (typeof r.cap === "number" && r.cap > 0) {
          return (
            <>
              <Track fill={pct(r.spent, r.cap)} warn={r.spent / r.cap >= 0.8} className="flex-1" />
              <span className={mono}>{`${usd(r.spent)} / $${r.cap}`}</span>
            </>
          );
        }
        return (
          <span className={mono}>
            {usd(r.spent)} spent
            {r.included ? (
              <span className="text-muted-foreground/60"> · after {n(r.included)} incl. min</span>
            ) : null}
          </span>
        );
      }}
    />
  );
}

/* M · One dollar scale down the column: every bar is dollars on the same axis, caps are ticks. */
function DollarScale() {
  const max = 60;
  return (
    <Table5
      cell={(r) => (
        <>
          <div className="relative h-1.5 flex-1 rounded-full bg-border/50">
            <div
              className={cn(
                "absolute inset-y-0 left-0 rounded-full",
                typeof r.cap === "number" && r.cap > 0 && r.spent / r.cap >= 0.8
                  ? "bg-[var(--rr-run)]"
                  : "bg-muted-foreground/70",
              )}
              style={{ width: `${pct(r.spent, max)}%` }}
            />
            {typeof r.cap === "number" && r.cap > 0 && (
              <div
                className="absolute -inset-y-1 w-0.5 rounded-full bg-foreground"
                style={{ left: `calc(${pct(r.cap, max)}% - 1px)` }}
              />
            )}
          </div>
          <span className={cn(mono, "w-[4.5rem] text-right")}>
            {r.spent === 0 && r.included ? `${n(r.used ?? 0)} incl.` : usd(r.spent)}
          </span>
        </>
      )}
    />
  );
}

/* N · Pace: with no cap, the bar runs to where this month is headed, so it always has an end. */
function Pace() {
  return (
    <Table5
      cell={(r) => {
        if (r.included && r.spent === 0) {
          return (
            <>
              <Track fill={pct(r.used ?? 0, r.included)} className="flex-1" />
              <span className={mono}>{`${n(r.used ?? 0)} / ${n(r.included)} min`}</span>
            </>
          );
        }
        const end = typeof r.cap === "number" && r.cap > 0 ? r.cap : (r.pace ?? r.spent);
        const paceAt =
          r.pace && typeof r.cap === "number" && r.cap > 0
            ? Math.min(100, pct(r.pace, r.cap))
            : null;
        return (
          <>
            <div className="relative h-1 flex-1 rounded-full bg-border">
              {r.cap === null && (
                <div
                  className="absolute inset-0 rounded-full"
                  style={{
                    background:
                      "repeating-linear-gradient(90deg, var(--muted-foreground) 0 2px, transparent 2px 5px)",
                    opacity: 0.35,
                  }}
                />
              )}
              <div
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  r.pace && typeof r.cap === "number" && r.pace > r.cap
                    ? "bg-[var(--rr-run)]"
                    : "bg-muted-foreground/80",
                )}
                style={{ width: `${pct(r.spent, end)}%` }}
              />
              {paceAt !== null && paceAt < 100 && (
                <div
                  className="absolute -inset-y-1 w-px bg-muted-foreground"
                  style={{ left: `${paceAt}%` }}
                />
              )}
            </div>
            <span className={mono}>
              {usd(r.spent)}
              <span className="text-muted-foreground/60">
                {r.pace ? ` → ~$${Math.round(r.pace)}` : ""}
              </span>
            </span>
          </>
        );
      }}
    />
  );
}

export function ProtoEditor({
  variant,
  above,
  below,
  aside,
}: {
  variant: string;
  above?: ReactNode;
  below?: ReactNode;
  aside?: ReactNode;
}) {
  const body =
    variant === "a" ? (
      <OneList />
    ) : variant === "b" ? (
      <Columns edit />
    ) : variant === "c" ? (
      <Rail />
    ) : variant === "d" ? (
      <Columns edit={false} />
    ) : variant === "f" ? (
      <SpendColumn />
    ) : variant === "g" ? (
      <PaidZone />
    ) : variant === "h" ? (
      <TwoPart />
    ) : variant === "l" ? (
      <BoundedOnly />
    ) : variant === "m" ? (
      <DollarScale />
    ) : variant === "n" ? (
      <Pace />
    ) : variant === "j" ? (
      <SpendCaps />
    ) : variant === "k" ? (
      <SpendCaps menu />
    ) : variant === "i" ? (
      <CapMenu />
    ) : (
      <Tiles />
    );
  return (
    <Shell above={above} below={below} aside={aside}>
      {body}
    </Shell>
  );
}

export function EditOrderButton() {
  return (
    <Button variant="outline" size="sm">
      <PencilIcon aria-hidden />
      Edit order
    </Button>
  );
}
