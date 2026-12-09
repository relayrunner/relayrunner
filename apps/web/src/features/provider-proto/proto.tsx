// PROTOTYPE ONLY (design directions for folding Settings › Providers into the provider pages).
// Sample data, switched with `?v=a|b|c` on /providers and /providers/<id>. Not for merge.
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CopyIcon,
  FlaskConicalIcon,
  KeyRoundIcon,
  RouteIcon,
  Settings2Icon,
  ShieldCheckIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { ProviderMark } from "@/components/providers";
import { ago, StateIcon, useRecentEvaluations } from "@/components/recent-evaluations";
import { DataTable, dataTableColumns, NUM } from "@/components/ui/data-table";
import type { RecentEvaluation } from "@/lib/evaluations";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";

export const protoVariant = () => {
  const v = new URLSearchParams(window.location.search).get("v");
  return v === "a" || v === "b" || v === "c" ? v : null;
};

type AccountState = {
  how: "sign-in" | "token" | "cli";
  name: string;
  synced: string;
  reads: string;
  recent: string;
} | null;

export type ProtoConnection = {
  app: boolean;
  /** null: the provider has no account link we can read. */
  account: AccountState | undefined;
  signIn: boolean;
  token?: string;
  command?: string;
  router: { step: number; limit: string | null } | null;
  plan: string;
  included?: { used: number; of: number; unit: string };
};

const CONNECTIONS: Record<string, ProtoConnection> = {
  depot: {
    app: true,
    account: {
      how: "token",
      name: "acme",
      synced: "12m ago",
      reads: "Billable minutes per job",
      recent: "1.3K jobs and 5,310 billable minutes in the last 30 days",
    },
    signIn: false,
    token: "API token",
    router: { step: 3, limit: null },
    plan: "Developer · $20/mo",
    included: { used: 1520, of: 2000, unit: "min" },
  },
  blacksmith: {
    app: true,
    account: {
      how: "cli",
      name: "acme",
      synced: "4m ago",
      reads: "Billable minutes and cost per day",
      recent: "1.6K jobs and 7,085 vCPU minutes in the last 30 days",
    },
    signIn: false,
    token: "Organization token",
    command: "npx relayrunner blacksmith connect",
    router: { step: 2, limit: "Up to 100% of free minutes" },
    plan: "Pay as you go",
    included: { used: 2210, of: 3000, unit: "min" },
  },
  boat: {
    app: false,
    account: null,
    signIn: true,
    token: "API key",
    router: null,
    plan: "Hobby · $20/mo",
  },
  github: {
    app: true,
    account: undefined,
    signIn: false,
    router: { step: 5, limit: "Up to 90% of included minutes" },
    plan: "With your GitHub plan",
    included: { used: 1230, of: 2000, unit: "min" },
  },
  ubicloud: {
    app: true,
    account: undefined,
    signIn: false,
    router: { step: 4, limit: null },
    plan: "Pay as you go",
  },
};

export const protoConnection = (provider: string): ProtoConnection =>
  CONNECTIONS[provider] ?? {
    app: false,
    account: undefined,
    signIn: false,
    router: null,
    plan: "Pay as you go",
  };

/** How far along: GitHub App, account (when there is one to link), Router. */
export function setupSteps(c: ProtoConnection) {
  const steps = [
    { key: "app", done: c.app },
    ...(c.account === undefined ? [] : [{ key: "account", done: !!c.account }]),
    { key: "router", done: !!c.router },
  ];
  return { done: steps.filter((s) => s.done).length, total: steps.length };
}

const Dot = ({ on }: { on: boolean }) =>
  on ? (
    <CheckIcon aria-hidden className="size-4 shrink-0 text-go" />
  ) : (
    <CircleDashedIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
  );

function Ext({
  href = "#",
  children,
  variant = "outline" as const,
}: {
  href?: string;
  children: ReactNode;
  variant?: "outline" | "default" | "ghost";
}) {
  return (
    <Button asChild size="sm" variant={variant}>
      <a href={href} onClick={(e) => e.preventDefault()}>
        {children}
        <ArrowUpRightIcon aria-hidden className="size-3.5" />
      </a>
    </Button>
  );
}

function Meter({ used, of, unit }: { used: number; of: number; unit: string }) {
  const pct = Math.min(100, (used / of) * 100);
  return (
    <div className="grid gap-1.5">
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-foreground/60" style={{ width: `${pct}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">
        {used.toLocaleString()} of {of.toLocaleString()} {unit} used · resets Jan 1
      </p>
    </div>
  );
}

// ---------- The connection pieces, shared by every direction ----------

function AppBody({ provider, c }: { provider: string; c: ProtoConnection }) {
  const { name } = providerInfo(provider);
  return c.app ? (
    <p className="text-sm text-muted-foreground">
      Installed on <strong className="text-foreground">acme</strong> · all repositories
    </p>
  ) : (
    <div className="grid gap-2">
      <p className="text-sm text-muted-foreground">
        {name}'s GitHub App picks up jobs that ask for its labels.
      </p>
      <div>
        <Ext variant="default">Install {name} on GitHub</Ext>
      </div>
    </div>
  );
}

function AccountBody({ provider, c }: { provider: string; c: ProtoConnection }) {
  const { name } = providerInfo(provider);
  const [keyOpen, setKeyOpen] = useState(false);
  if (c.account === undefined)
    return <p className="text-sm text-muted-foreground">{name} has no account to link.</p>;
  if (c.account)
    return (
      <div className="grid gap-1 text-sm">
        <p className="text-muted-foreground">
          {c.account.name} ·{" "}
          {c.account.how === "sign-in"
            ? `Connected with ${name} sign-in`
            : c.account.how === "cli"
              ? "Org token from the CLI"
              : "Token ending x7Qa"}{" "}
          · Synced {c.account.synced}
        </p>
        <p>{c.account.recent}.</p>
      </div>
    );
  return (
    <div className="grid gap-3 text-sm">
      <p className="text-muted-foreground">
        Link your {name} account to read what it actually billed, and its limits, instead of an
        estimate.
      </p>
      {c.signIn && (
        <div className="flex flex-wrap items-center gap-3">
          <Ext variant="default">Connect with {name}</Ext>
          {!keyOpen && (
            <button
              type="button"
              onClick={() => setKeyOpen(true)}
              className="inline-flex items-center gap-0.5 text-xs text-go hover:text-go-hover"
            >
              Use {c.token === "API key" ? "an" : "a"} {c.token} instead
              <ChevronRightIcon aria-hidden className="size-3" />
            </button>
          )}
        </div>
      )}
      {c.command && (
        <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2">
          <code className="min-w-0 flex-1 truncate font-mono text-xs">{c.command}</code>
          <CopyIcon aria-hidden className="size-4 text-muted-foreground" />
        </div>
      )}
      {(!c.signIn || keyOpen) && (
        <div className="flex flex-wrap items-end gap-2">
          <Field label={c.token ?? "Token"} className="min-w-0 flex-1 basis-56">
            <Input type="password" placeholder={`Paste your ${name} ${c.token ?? "token"}`} />
          </Field>
          <Button variant={c.signIn ? "outline" : "default"}>Connect</Button>
        </div>
      )}
    </div>
  );
}

function AccountActions({ c }: { c: ProtoConnection }) {
  if (!c.account) return null;
  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline">
        Test
      </Button>
      <Button size="sm" variant="outline">
        {c.signIn ? "Reconnect" : "Replace token"}
      </Button>
      <Button size="sm" variant="ghost">
        Disconnect
      </Button>
    </div>
  );
}

function RouterBody({ provider, c }: { provider: string; c: ProtoConnection }) {
  const { name } = providerInfo(provider);
  return c.router ? (
    <div className="grid gap-1 text-sm">
      <p>
        Step {c.router.step} of your runner order
        {c.router.limit ? ` · ${c.router.limit}` : ""}
      </p>
      <Link to="/router" className="w-fit text-xs text-go hover:text-go-hover">
        Edit in Router
      </Link>
    </div>
  ) : (
    <div className="grid gap-2 text-sm">
      <p className="text-muted-foreground">Not in your runner order, so no jobs go to {name}.</p>
      <div>
        <Button size="sm" variant={c.app ? "default" : "outline"} disabled={!c.app}>
          <RouteIcon />
          Add to Router
        </Button>
      </div>
    </div>
  );
}

const SECTIONS = [
  { key: "app", title: "GitHub App", icon: ShieldCheckIcon },
  { key: "account", title: "Account", icon: KeyRoundIcon },
  { key: "router", title: "Router", icon: RouteIcon },
] as const;

function isDone(key: string, c: ProtoConnection) {
  return key === "app" ? c.app : key === "account" ? !!c.account : !!c.router;
}

function statusText(key: string, c: ProtoConnection, _name: string) {
  if (key === "app") return c.app ? "Installed" : "Not installed";
  if (key === "account")
    return c.account === undefined ? "Nothing to link" : c.account ? c.account.name : "Not linked";
  return c.router ? `Step ${c.router.step}` : "Not in Router";
}

// ---------- A · Connection strip + manage sheet ----------

export function ConnectionStripA({ provider }: { provider: string }) {
  const c = protoConnection(provider);
  const { name } = providerInfo(provider);
  const [open, setOpen] = useState<string | null>(null);
  const sections = SECTIONS.filter((s) => s.key !== "account" || c.account !== undefined);
  return (
    <>
      <div
        className={cn("grid gap-3", sections.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2")}
      >
        {sections.map(({ key, title, icon: Icon }) => {
          const done = isDone(key, c);
          return (
            <button
              key={key}
              type="button"
              onClick={() => setOpen(key)}
              className={cn(
                "grid gap-1 rounded-xl border bg-card px-4 py-3 text-left transition-colors hover:bg-muted/40",
                !done && "border-dashed",
              )}
            >
              <span className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  <Icon aria-hidden className="size-3.5" />
                  {title}
                </span>
                <Settings2Icon aria-hidden className="size-3.5" />
              </span>
              <span className="flex items-center gap-1.5 font-medium">
                <Dot on={done} />
                {statusText(key, c, name)}
              </span>
              <span className="text-xs text-muted-foreground">
                {key === "app"
                  ? c.app
                    ? "acme · all repositories"
                    : `Install to run jobs on ${name}`
                  : key === "account"
                    ? c.account
                      ? `Synced ${c.account.synced} · actual billing`
                      : "Link for actual billing and limits"
                    : c.router
                      ? (c.router.limit ?? "No limit")
                      : "Add it to send jobs here"}
              </span>
            </button>
          );
        })}
      </div>
      <Sheet open={open !== null} onOpenChange={(o) => !o && setOpen(null)}>
        <SheetContent className="w-full gap-0 sm:max-w-md">
          <div className="grid gap-1 border-b p-5">
            <SheetTitle className="flex items-center gap-2">
              <ProviderMark provider={provider} />
              {name} connection
            </SheetTitle>
            <SheetDescription>acme workspace</SheetDescription>
          </div>
          <div className="grid gap-6 overflow-y-auto p-5">
            {sections.map(({ key, title, icon: Icon }) => (
              <section key={key} className="grid gap-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  <Icon aria-hidden className="size-4 text-muted-foreground" />
                  {title}
                </h3>
                {key === "app" && <AppBody provider={provider} c={c} />}
                {key === "account" && (
                  <>
                    <AccountBody provider={provider} c={c} />
                    <AccountActions c={c} />
                  </>
                )}
                {key === "router" && <RouterBody provider={provider} c={c} />}
              </section>
            ))}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

// ---------- B · Tabs, with a Connection tab ----------

export const B_TABS = ["Overview", "Evaluations", "Pricing", "Connection"] as const;
export type BTab = (typeof B_TABS)[number];

export function TabsB({ tab, onTab }: { tab: BTab; onTab: (t: BTab) => void }) {
  return (
    <nav className="-mb-px flex gap-5 border-b text-sm">
      {B_TABS.map((t) => (
        <button
          key={t}
          type="button"
          onClick={() => onTab(t)}
          className={cn(
            "border-b-2 pb-2.5 font-medium transition-colors",
            t === tab
              ? "border-foreground text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {t}
        </button>
      ))}
    </nav>
  );
}

export function StatusChipB({ provider }: { provider: string }) {
  const c = protoConnection(provider);
  const { done, total } = setupSteps(c);
  const full = done === total;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs",
        full ? "text-foreground" : "border-dashed text-muted-foreground",
      )}
    >
      <Dot on={full} />
      {full ? "Connected" : `Set up ${done} of ${total}`}
    </span>
  );
}

function Row({ title, detail, children }: { title: string; detail: string; children: ReactNode }) {
  return (
    <div className="grid gap-4 border-b py-6 last:border-b-0 md:grid-cols-[14rem_1fr]">
      <div className="grid content-start gap-1">
        <h3 className="text-sm font-semibold">{title}</h3>
        <p className="text-xs text-muted-foreground">{detail}</p>
      </div>
      <div className="grid content-start gap-3">{children}</div>
    </div>
  );
}

export function ConnectionTabB({ provider }: { provider: string }) {
  const c = protoConnection(provider);
  const { name } = providerInfo(provider);
  return (
    <div className="grid max-w-4xl">
      <Row title="GitHub App" detail={`Lets ${name} run jobs that ask for its labels.`}>
        <AppBody provider={provider} c={c} />
        {c.app && (
          <div>
            <Ext>Configure on GitHub</Ext>
          </div>
        )}
      </Row>
      {c.account !== undefined && (
        <Row title="Account" detail="Actual billing, included minutes and limits.">
          <AccountBody provider={provider} c={c} />
          <AccountActions c={c} />
        </Row>
      )}
      {c.included && (
        <Row title="Included minutes" detail={`From ${name}, this billing month.`}>
          <Meter {...c.included} />
        </Row>
      )}
      <Row title="Router" detail="Where it sits in your runner order, and its limits.">
        <RouterBody provider={provider} c={c} />
      </Row>
      <Row title="Plan" detail="What you pay, for cost estimates.">
        <p className="text-sm">{c.plan}</p>
        <div>
          <Button size="sm" variant="outline">
            Change plan
          </Button>
        </div>
      </Row>
    </div>
  );
}

// ---------- C · Right rail ----------

export function RailC({ provider }: { provider: string }) {
  const c = protoConnection(provider);
  const { name } = providerInfo(provider);
  const { done, total } = setupSteps(c);
  const sections = SECTIONS.filter((s) => s.key !== "account" || c.account !== undefined);
  const full = done === total;
  return (
    <aside className="grid content-start gap-4 lg:sticky lg:top-6">
      <div className="grid gap-0 rounded-xl border bg-card">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h2 className="text-sm font-semibold">{full ? "Connected" : "Set up"}</h2>
          <span className="text-xs text-muted-foreground">
            {done} of {total}
          </span>
        </div>
        <ol className="grid">
          {sections.map(({ key, title }, i) => {
            const on = isDone(key, c);
            const next = !on && sections.slice(0, i).every((s) => isDone(s.key, c));
            return (
              <li key={key} className="grid gap-2 border-b px-4 py-3 last:border-b-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Dot on={on} />
                    {title}
                  </span>
                  <span className="text-xs text-muted-foreground">{statusText(key, c, name)}</span>
                </div>
                {(next || (!on && key === "account")) && (
                  <div className="pl-6">
                    {key === "app" && <Ext variant="default">Install on GitHub</Ext>}
                    {key === "account" &&
                      (c.signIn ? (
                        <Ext variant={next ? "default" : "outline"}>Connect with {name}</Ext>
                      ) : (
                        <Button size="sm" variant={next ? "default" : "outline"}>
                          Add {c.token}
                        </Button>
                      ))}
                    {key === "router" && (
                      <Button size="sm">
                        <RouteIcon />
                        Add to Router
                      </Button>
                    )}
                  </div>
                )}
                {on && key === "account" && c.account && (
                  <p className="pl-6 text-xs text-muted-foreground">
                    Synced {c.account.synced} ·{" "}
                    <button type="button" className="text-go hover:text-go-hover">
                      Manage
                    </button>
                  </p>
                )}
                {on && key === "router" && c.router?.limit && (
                  <p className="pl-6 text-xs text-muted-foreground">{c.router.limit}</p>
                )}
              </li>
            );
          })}
        </ol>
      </div>
      <div className="grid gap-3 rounded-xl border bg-card px-4 py-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Plan</h2>
          <button type="button" className="text-xs text-go hover:text-go-hover">
            Change
          </button>
        </div>
        <p className="text-sm">{c.plan}</p>
        {c.included ? (
          <Meter {...c.included} />
        ) : (
          <p className="text-xs text-muted-foreground">
            {c.account === null
              ? `Link your account to see included minutes.`
              : "No included minutes."}
          </p>
        )}
      </div>
      <div className="grid gap-2 rounded-xl border bg-card px-4 py-3 text-sm">
        <h2 className="font-semibold">Links</h2>
        {["Dashboard", "Docs", "Pricing"].map((l) => (
          <a
            key={l}
            href="#"
            className="flex items-center justify-between text-muted-foreground hover:text-foreground"
          >
            {l}
            <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </a>
        ))}
      </div>
    </aside>
  );
}

// ---------- Index pieces ----------

/** A: three status dots under the provider's name. */
export function ConnectionDots({ provider }: { provider: string }) {
  if (provider === "other") return null;
  const c = protoConnection(provider);
  const sections = SECTIONS.filter((s) => s.key !== "account" || c.account !== undefined);
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {sections.map(({ key, title }) => (
        <span key={key} className="flex items-center gap-1">
          <Dot on={isDone(key, c)} />
          {key === "router" && c.router ? `Step ${c.router.step}` : title}
        </span>
      ))}
    </span>
  );
}

/** C: setup progress in one cell. */
export function SetupCell({ provider }: { provider: string }) {
  if (provider === "other") return null;
  const c = protoConnection(provider);
  const { done, total } = setupSteps(c);
  return (
    <span className="flex items-center justify-end gap-2 text-sm">
      <span className="flex gap-0.5">
        {Array.from({ length: total }, (_, i) => (
          <span key={i} className={cn("h-1.5 w-4 rounded-full", i < done ? "bg-go" : "bg-muted")} />
        ))}
      </span>
      <span className={done === total ? "" : "text-muted-foreground"}>
        {done === total ? "Ready" : `${done} of ${total}`}
      </span>
    </span>
  );
}

// ---------- B · Evaluations tab ----------

/** Older sample evaluations, so the dev preview shows a full history (prototype only). */
function withHistory(list: RecentEvaluation[]): RecentEvaluation[] {
  if (!import.meta.env.DEV || list.length === 0) return list;
  const day = 86_400_000;
  const base = list[list.length - 1]!;
  const old = [
    { days: 41, workflow: "CI", repository: "acme/web", vcpus: 2, ms: 402_000, usd: 0.21 },
    { days: 58, workflow: "Test", repository: "acme/api", vcpus: 4, ms: 288_000, usd: 0.34 },
    { days: 73, workflow: "Release", repository: "acme/cli", vcpus: 8, ms: 512_000, usd: 0.9 },
    { days: 96, workflow: "CI", repository: "acme/web", vcpus: 4, ms: 365_000, usd: 0.33 },
  ];
  return [
    ...list,
    ...old.map((o, i) => ({
      ...base,
      id: `sample-old-${i}`,
      state: (i === 2 ? "cancelled" : "done") as RecentEvaluation["state"],
      workflow: o.workflow,
      repository: o.repository,
      vcpus: o.vcpus,
      createdAt: Date.now() - o.days * day,
      attempt: 5,
      finished: i === 2 ? 3 : 5,
      ms: o.ms,
      usd: o.usd,
      baselineMs: o.ms * 1.45,
      baselineUsd: o.usd * 1.6,
      routedRuns: i === 0 ? 212 : i === 3 ? 87 : 0,
    })),
  ];
}

const pctChange = (now: number | null, then: number | null) =>
  now === null || then === null || then === 0 ? null : Math.round(((now - then) / then) * 100);

function Versus({ now, change }: { now: string; change: number | null }) {
  return (
    <span className="grid justify-items-end">
      <span>{now}</span>
      {change !== null && (
        <span className="text-xs text-muted-foreground">
          {change < 0 ? `${-change}% less` : change > 0 ? `${change}% more` : "Same"} than before
        </span>
      )}
    </span>
  );
}

const evalColumn = dataTableColumns<RecentEvaluation>();
const evalColumns = evalColumn.columns([
  evalColumn.accessor((e) => e.workflow ?? e.workflowPath, {
    id: "workflow",
    header: "Workflow",
    sortFn: "text",
    cell: ({ row }) => {
      const e = row.original;
      return (
        <span className="flex items-center gap-3">
          <StateIcon state={e.state} />
          <span className="grid">
            <Link
              to="/providers/$provider/evaluate"
              params={{ provider: e.provider }}
              search={{ id: e.id }}
              className="font-medium hover:underline"
            >
              {e.workflow ?? e.workflowPath.split("/").pop()}
            </Link>
            <span className="text-xs text-muted-foreground">{e.repository}</span>
          </span>
        </span>
      );
    },
  }),
  evalColumn.accessor("vcpus", {
    header: "Size",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ getValue }) => `${getValue()} vCPU`,
  }),
  evalColumn.accessor((e) => e.finished, {
    id: "runs",
    header: "Runs",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => `${row.original.finished} of ${row.original.runs}`,
  }),
  evalColumn.accessor((e) => e.ms ?? undefined, {
    id: "time",
    header: "Typical run",
    sortFn: "basic",
    meta: NUM,
    cell: ({ row }) => {
      const e = row.original;
      if (e.ms === null) return "—";
      const s = Math.round(e.ms / 1000);
      return (
        <Versus
          now={`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`}
          change={pctChange(e.ms, e.baselineMs)}
        />
      );
    },
  }),
  evalColumn.accessor((e) => e.usd ?? undefined, {
    id: "cost",
    header: "Cost a run",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => {
      const e = row.original;
      if (e.usd === null) return "—";
      return <Versus now={`$${e.usd.toFixed(2)}`} change={pctChange(e.usd, e.baselineUsd)} />;
    },
  }),
  evalColumn.accessor("routedRuns", {
    header: "In CI since",
    sortFn: "basic",
    sortDescFirst: true,
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) =>
      row.original.routedRuns > 0 ? (
        <Link
          to="/performance/workflow"
          search={{ repo: row.original.repositoryId, workflow: row.original.workflow ?? undefined }}
          className="hover:underline"
        >
          {row.original.routedRuns.toLocaleString()} runs
        </Link>
      ) : (
        <span className="text-muted-foreground">—</span>
      ),
  }),
  evalColumn.accessor("createdAt", {
    header: "Started",
    sortFn: "basic",
    sortDescFirst: true,
    meta: NUM,
    cell: ({ getValue }) => <span className="text-muted-foreground">{ago(getValue())}</span>,
  }),
]);

export function EvaluationsTabB({ provider }: { provider: string }) {
  const recent = useRecentEvaluations(provider);
  const { name } = providerInfo(provider);
  const list = recent ? withHistory(recent) : undefined;
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">Evaluations</h2>
        <Button asChild size="sm">
          <Link to="/providers/$provider/evaluate" params={{ provider }}>
            <FlaskConicalIcon />
            New evaluation
          </Link>
        </Button>
      </div>
      {list === undefined ? null : list.length === 0 ? (
        <p className="rounded-xl border border-dashed bg-card px-4 py-6 text-sm text-muted-foreground">
          Run one of your workflows on {name} five times and compare it with its recent runs.
        </p>
      ) : (
        <DataTable
          columns={evalColumns}
          data={list}
          getRowId={(e) => e.id}
          initialSorting={[{ id: "createdAt", desc: true }]}
          rowHeight={57}
        />
      )}
    </div>
  );
}
