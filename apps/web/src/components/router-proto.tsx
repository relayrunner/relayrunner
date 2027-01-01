// Throwaway: design directions for many routers, on `/router?proto=<board>`. Never merged.
import type { RunnerKey, RunnerStep } from "@relayrunner/runner-order";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  EllipsisIcon,
  FileCodeIcon,
  FolderGit2Icon,
  GripVerticalIcon,
  PlusIcon,
  Settings2Icon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { ProviderMark } from "@/components/providers";
import { RAIL_ASIDE, RAIL_HEADING, RAIL_LINE } from "@/components/rail-text";
import { protoJobs, RunnerOrderEditor } from "@/components/runner-order-editor";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { AccountUsage } from "@/lib/actions-usage";
import { listMachines, type Machine } from "@/lib/machines";
import type { ProviderSpend } from "@/lib/provider-spend";
import { cn } from "@/lib/utils";

export const PROTO = new URLSearchParams(window.location.search).get("proto");

type Use = { repo: string; workflow?: string; job?: string; by: "file" | "app"; jobs: number };
type Sample = {
  name: string;
  isDefault?: boolean;
  steps: RunnerStep[];
  jobs: string;
  spend: string;
  uses: Use[];
};
const S = (steps: unknown[]) => steps as RunnerStep[];
export const ROUTERS: Sample[] = [
  {
    name: "default",
    isDefault: true,
    jobs: "1,360",
    spend: "$2.74",
    steps: S([
      { key: "machine" },
      { key: "github", limit: { percent: 100 } },
      { key: "blacksmith", spendLimit: { usd: 250 } },
      { key: "ubicloud", spendLimit: { usd: 20 } },
      { key: "github" },
    ]),
    uses: [
      { repo: "acme/app", workflow: "ci", job: "build", by: "app", jobs: 1 },
      { repo: "acme/app", workflow: "ci", job: "test", by: "app", jobs: 1 },
      { repo: "acme/app", workflow: "ci", job: "typecheck", by: "app", jobs: 1 },
      { repo: "acme/api", workflow: "docker", job: "image", by: "app", jobs: 1 },
      { repo: "acme/api", workflow: "nightly", by: "app", jobs: 2 },
    ],
  },
  {
    name: "release",
    jobs: "38",
    spend: "$0.92",
    steps: S([
      { key: "github", limit: { percent: 100 } },
      { key: "blacksmith", spendLimit: { usd: 50 } },
    ]),
    uses: [
      { repo: "acme/app", workflow: "release", by: "file", jobs: 2 },
      { repo: "acme/api", workflow: "deploy", by: "file", jobs: 1 },
    ],
  },
  {
    name: "lite",
    jobs: "486",
    spend: "Free",
    steps: S([{ key: "machine" }, { key: "github", limit: { percent: 100 } }]),
    uses: [
      { repo: "acme/docs", by: "app", jobs: 2 },
      { repo: "acme/site", by: "app", jobs: 3 },
      { repo: "acme/app", workflow: "ci", job: "lint", by: "file", jobs: 1 },
    ],
  },
  {
    name: "heavy",
    jobs: "64",
    spend: "$2.48",
    steps: S([
      { key: "blacksmith", spendLimit: { usd: 250 } },
      { key: "depot", spendLimit: { usd: 100 } },
    ]),
    uses: [{ repo: "acme/app", workflow: "e2e", by: "app", jobs: 1 }],
  },
  {
    name: "macos",
    jobs: "52",
    spend: "$3.12",
    steps: S([
      { key: "machine" },
      { key: "groundbox", spendLimit: { usd: 50 } },
      { key: "instabox" },
    ]),
    uses: [
      { repo: "acme/ios", workflow: "ci", by: "file", jobs: 2 },
      { repo: "acme/ios", workflow: "testflight", by: "file", jobs: 1 },
      { repo: "acme/app", workflow: "desktop", job: "build-mac", by: "file", jobs: 1 },
    ],
  },
];
const NAMES: Record<string, string> = {
  machine: "Self-hosted",
  github: "GitHub-hosted",
  blacksmith: "Blacksmith",
  depot: "Depot",
  ubicloud: "Ubicloud",
  groundbox: "Groundbox",
  instabox: "InstaBox",
};
const capText = (step: RunnerStep) => {
  const s = step as { key: string; limit?: unknown; spendLimit?: { usd: number } };
  if (s.key === "machine") return "Free";
  return s.limit ? "$0" : s.spendLimit ? `$${s.spendLimit.usd}` : "Unlimited";
};
const mono = "font-mono text-[13px] font-semibold";
const jobCount = (n: number) => `${n} job${n === 1 ? "" : "s"}`;

function Chain({ steps, small }: { steps: RunnerStep[]; small?: boolean }) {
  return (
    <span className="flex items-center gap-1">
      {steps.map((step, i) => (
        <span key={i} className="flex items-center gap-1" title={NAMES[step.key]}>
          {i > 0 && <ChevronRightIcon aria-hidden className="size-3 text-muted-foreground" />}
          <ProviderMark
            provider={step.key}
            className={small ? "size-4 rounded-[4px]" : undefined}
          />
        </span>
      ))}
    </span>
  );
}
const useIcon = (u: Use) => (u.job ? FileCodeIcon : u.workflow ? WorkflowIcon : FolderGit2Icon);
function UseText({ use }: { use: Use }) {
  return (
    <span className="truncate">
      <span className={use.workflow ? "text-muted-foreground" : ""}>{use.repo}</span>
      {use.workflow && (
        <span className={use.job ? "text-muted-foreground" : ""}>
          {" · "}
          {use.workflow}
        </span>
      )}
      {use.job && (
        <>
          {" / "}
          {use.job}
        </>
      )}
    </span>
  );
}
function NewRouter({ variant = "default" as "default" | "outline" }) {
  return (
    <Button size="sm" variant={variant}>
      <PlusIcon aria-hidden />
      New router
    </Button>
  );
}

// A: every router is a row, and opens its own page.
const ROW = "grid grid-cols-[11rem_12rem_minmax(0,1fr)_5rem_5rem_1rem] items-center gap-x-5 px-4";
function ListHead() {
  return (
    <div className={cn(ROW, "border-b py-2 text-xs text-muted-foreground")}>
      <span>Router</span>
      <span>Runners</span>
      <span>Used by</span>
      <span className="text-right">Jobs, 7d</span>
      <span className="text-right">Spend, 7d</span>
      <span />
    </div>
  );
}
function ListRow({ r, only }: { r: Sample; only?: boolean }) {
  return (
    <a href="#r" className={cn(ROW, "border-b py-4 last:border-b-0 hover:bg-accent/40")}>
      <span className="flex items-center gap-2">
        <span className="font-mono text-sm font-semibold">{r.name}</span>
      </span>
      <Chain steps={r.steps} />
      <span className="grid min-w-0 gap-1 text-[13px]">
        {r.isDefault ? (
          <span className="text-muted-foreground">{only ? "Every job" : "Every other job"}</span>
        ) : (
          r.uses.map((u, i) => {
            const Icon = useIcon(u);
            return (
              <span key={i} className="flex min-w-0 items-center gap-2">
                <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <UseText use={u} />
              </span>
            );
          })
        )}
      </span>
      <span className="text-right text-[13px] tabular-nums">{r.jobs}</span>
      <span className="text-right text-[13px] text-muted-foreground tabular-nums">{r.spend}</span>
      <ChevronRightIcon aria-hidden className="size-4 text-muted-foreground" />
    </a>
  );
}
function List() {
  return (
    <section>
      <PageHeader title="Routers" action={<NewRouter />} />
      <div className="overflow-hidden rounded-xl border bg-card">
        <ListHead />
        {ROUTERS.map((r) => (
          <ListRow key={r.name} r={r} />
        ))}
      </div>
    </section>
  );
}
const STARTERS: { name: string; line: string; steps: RunnerStep[] }[] = [
  { name: "release", line: "Deploys and releases on hosted runners", steps: ROUTERS[1]!.steps },
  { name: "lite", line: "Checks that never cost anything", steps: ROUTERS[2]!.steps },
  { name: "heavy", line: "Big builds on fast runners", steps: ROUTERS[3]!.steps },
];
function FirstTime() {
  return (
    <section>
      <PageHeader title="Routers" action={<NewRouter />} />
      <div className="overflow-hidden rounded-xl border bg-card">
        <ListHead />
        <ListRow only r={{ ...ROUTERS[0]!, jobs: "2,000", spend: "$9.26" }} />
      </div>
      <h2 className="mt-8 mb-3 text-sm font-semibold">Add another router</h2>
      <div className="grid grid-cols-3 gap-3">
        {STARTERS.map((s) => (
          <button
            key={s.name}
            type="button"
            className="grid gap-4 rounded-xl border border-dashed px-4 py-4 text-left hover:bg-card"
          >
            <span className="flex items-center justify-between">
              <span className="font-mono text-sm font-semibold">{s.name}</span>
              <PlusIcon aria-hidden className="size-4 text-go" />
            </span>
            <span className="text-[13px] text-muted-foreground">{s.line}</span>
            <Chain steps={s.steps} />
          </button>
        ))}
      </div>
    </section>
  );
}

type Loaded = { accounts: AccountUsage[]; spend: ProviderSpend | null };
function Order({
  r,
  loaded,
  below,
  aside,
}: {
  r: Sample;
  loaded: Loaded;
  below: ReactNode;
  aside: ReactNode;
}) {
  const [machines, setMachines] = useState<Machine[] | null>(null);
  useEffect(() => void listMachines().then((m) => setMachines(m.machines)), []);
  return (
    <RunnerOrderEditor
      workspaceId="w"
      name={r.name}
      order={{ steps: r.steps }}
      isDefault={false}
      editable
      machines={machines}
      accounts={loaded.accounts}
      spend={loaded.spend}
      installedApps={["blacksmith", "depot", "ubicloud", "groundbox", "instabox"]}
      below={below}
      aside={
        aside && (
          <div className="grid min-w-0 flex-[0_1_240px] content-start [&>*]:py-3 [&>*+*]:border-t [&>*:first-child]:pt-0">
            {aside}
          </div>
        )
      }
    />
  );
}
function Snippet({ name }: { name: string }) {
  return (
    <section className="grid gap-2">
      <h2 className={RAIL_HEADING}>In a workflow</h2>
      <div className="flex items-start justify-between rounded-lg border bg-card px-3 py-2.5 font-mono text-[12px] leading-5">
        <pre>
          <span className="text-muted-foreground">with:</span>
          {name === "macos" && "\n  os: macos"}
          {"\n  "}router: <span className="text-go">{name}</span>
        </pre>
        <CopyIcon aria-hidden className="mt-0.5 size-3.5 text-muted-foreground" />
      </div>
    </section>
  );
}
function UsedBy({ r }: { r: Sample }) {
  return (
    <section className="rounded-xl border bg-card">
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="text-sm font-semibold">Used by</h2>
        {!/^[ef]/.test(PROTO ?? "") && (
          <Button size="xs" variant="outline">
            <PlusIcon aria-hidden />
            Add jobs
          </Button>
        )}
      </div>
      {r.isDefault && (
        <div className="flex items-center gap-2.5 border-t px-4 py-2.5 text-[13px]">
          <span className="flex-1">Every job without a router</span>
          <span className="text-xs text-muted-foreground">6 jobs</span>
          <span className="w-32" />
        </div>
      )}
      {!r.isDefault &&
        r.uses.map((u, i) => {
          const Icon = useIcon(u);
          return (
            <div key={i} className="flex items-center gap-2.5 border-t px-4 py-2.5 text-[13px]">
              <Icon aria-hidden className="size-3.5 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <UseText use={u} />
              </span>
              <span className="text-xs text-muted-foreground">{jobCount(u.jobs)}</span>
              <span className="flex w-32 items-center justify-end gap-2 text-xs text-muted-foreground">
                {u.by === "file" ? (
                  <span className="font-mono">{u.workflow}.yml</span>
                ) : (
                  <XIcon aria-label="Remove" className="size-3.5" />
                )}
              </span>
            </div>
          );
        })}
    </section>
  );
}
function Detail({ r, loaded, crumb }: { r: Sample; loaded: Loaded; crumb?: boolean }) {
  return (
    <section>
      {crumb && (
        <p className="mb-2 flex items-center gap-1 text-[13px] text-muted-foreground">
          Routers
          <ChevronRightIcon aria-hidden className="size-3.5" />
        </p>
      )}
      <PageHeader
        title={r.name}
        action={
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline">
              <Settings2Icon aria-hidden />
              Settings
            </Button>
            {!r.isDefault && (
              <Button size="icon-sm" variant="outline" aria-label="More">
                <EllipsisIcon aria-hidden />
              </Button>
            )}
          </div>
        }
      />
      <Order
        r={r}
        loaded={loaded}
        below={<UsedBy r={r} />}
        aside={
          <>
            {!r.isDefault && <Snippet name={r.name} />}
            <section className="grid gap-1.5">
              <h2 className={RAIL_HEADING}>Past 7 days</h2>
              <p className={RAIL_LINE}>
                <span>{r.jobs} jobs</span>
                <span className={RAIL_ASIDE}>{r.spend}</span>
              </p>
            </section>
          </>
        }
      />
    </section>
  );
}
function Create() {
  return (
    <>
      <List />
      <Dialog open>
        <DialogContent className="sm:max-w-xl">
          <div className="grid gap-5">
            <DialogHeader>
              <DialogTitle>New router</DialogTitle>
            </DialogHeader>
            <label className="grid gap-2 text-sm font-medium">
              Name
              <Input defaultValue="nightly" className="font-mono" />
            </label>
            <div className="grid gap-2">
              <span className="text-sm font-medium">Start with</span>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    ["Same as default", ROUTERS[0]!.steps],
                    ["Free only", ROUTERS[2]!.steps],
                    ["Hosted only", ROUTERS[1]!.steps],
                    ["Fastest", ROUTERS[3]!.steps],
                  ] as const
                ).map(([label, steps], i) => (
                  <button
                    key={label}
                    type="button"
                    className={cn(
                      "grid gap-2.5 rounded-lg border px-3 py-3 text-left text-[13px]",
                      i === 1 && "border-go bg-go/10",
                    )}
                  >
                    <span className="flex justify-between font-medium">
                      {label}
                      {i === 1 && <CheckIcon aria-hidden className="size-4 text-go" />}
                    </span>
                    <Chain steps={steps} small />
                  </button>
                ))}
              </div>
            </div>
            <div className="grid gap-2">
              <span className="text-sm font-medium">Use it for</span>
              <div className="rounded-lg border">
                <div className="flex items-center gap-2.5 px-3 py-2 text-[13px]">
                  <WorkflowIcon aria-hidden className="size-3.5 text-muted-foreground" />
                  <span className="flex-1">
                    <span className="text-muted-foreground">acme/api · </span>nightly
                  </span>
                  <span className="text-xs text-muted-foreground">2 jobs</span>
                  <XIcon aria-hidden className="size-3.5 text-muted-foreground" />
                </div>
                <div className="flex items-center gap-2 border-t px-3 py-2 text-[13px] text-muted-foreground">
                  <PlusIcon aria-hidden className="size-3.5" />
                  Repo, workflow or job
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline">Cancel</Button>
              <Button>Create router</Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

// C: routers side by side, each with its runners and the jobs on it. Jobs drag across.
function Lanes() {
  return (
    <section>
      <PageHeader title="Routers" action={<NewRouter />} />
      <div className="grid grid-cols-4 items-start gap-3">
        {ROUTERS.map((r) => (
          <div
            key={r.name}
            className={cn("rounded-xl border bg-card", r.name === "heavy" && "border-go")}
          >
            <div className="flex items-center gap-2 px-3.5 py-3">
              <span className="font-mono text-sm font-semibold">{r.name}</span>
              <EllipsisIcon aria-hidden className="ml-auto size-4 text-muted-foreground" />
            </div>
            <ol className="border-t px-3.5 py-2">
              {r.steps.map((s, i) => (
                <li key={i} className="flex items-center gap-2 py-1.5 text-[13px]">
                  <ProviderMark provider={s.key} />
                  <span className="flex-1">{NAMES[s.key]}</span>
                  <span className="text-xs text-muted-foreground">{capText(s)}</span>
                </li>
              ))}
              <li className="flex items-center gap-2 py-1.5 text-[13px] text-muted-foreground">
                <span className="flex size-5 items-center justify-center">
                  <PlusIcon aria-hidden className="size-3.5" />
                </span>
                Add runner
              </li>
            </ol>
            <div className="grid gap-1.5 border-t bg-background/60 p-2">
              {r.uses
                .filter((u) => !(r.isDefault && u.job === "build"))
                .map((u, i) => (
                  <JobCard key={i} use={u} />
                ))}
              {r.name === "heavy" && (
                <div className="relative h-[54px] rounded-lg border border-dashed border-go bg-go/10">
                  <div className="absolute top-2 -left-6 w-full -rotate-2 rounded-lg shadow-xl">
                    <JobCard use={ROUTERS[0]!.uses[0]!} />
                  </div>
                </div>
              )}
            </div>
            <p className="flex justify-between border-t px-3.5 py-2 text-xs text-muted-foreground tabular-nums">
              <span>{r.jobs} jobs this week</span>
              <span>{r.spend}</span>
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}
function JobCard({ use }: { use: Use }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border bg-card px-2 py-2 text-[13px]">
      <GripVerticalIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="grid min-w-0">
        <span className="truncate">
          {use.job ? `${use.workflow} / ${use.job}` : (use.workflow ?? "Whole repo")}
        </span>
        <span className="truncate text-xs text-muted-foreground">{use.repo}</span>
      </span>
    </div>
  );
}

// D: the jobs are the page, and each repo, workflow or job picks a router.
type Node = {
  depth: 0 | 1 | 2;
  name: string;
  router: string;
  set?: "app" | "file";
  open?: boolean;
  file?: string;
};
const TREE: Node[] = [
  { depth: 0, name: "acme/app", router: "default", open: true },
  { depth: 1, name: "ci", router: "default", open: true },
  { depth: 2, name: "build", router: "default" },
  { depth: 2, name: "lint", router: "lite", set: "file", file: "ci.yml" },
  { depth: 2, name: "test", router: "default" },
  { depth: 2, name: "typecheck", router: "default" },
  { depth: 1, name: "e2e", router: "heavy", set: "app" },
  { depth: 1, name: "release", router: "release", set: "file", file: "release.yml" },
  { depth: 0, name: "acme/api", router: "default", open: true },
  { depth: 1, name: "deploy", router: "release", set: "app" },
  { depth: 1, name: "docker", router: "default" },
  { depth: 1, name: "nightly", router: "default" },
  { depth: 0, name: "acme/docs", router: "lite", set: "app" },
  { depth: 0, name: "acme/ios", router: "default" },
  { depth: 0, name: "acme/site", router: "lite", set: "app" },
];
function Jobs({ menu }: { menu?: boolean }) {
  return (
    <section>
      <PageHeader title="Routers" />
      <div className="mb-6 grid grid-cols-5 gap-3">
        {ROUTERS.map((r) => (
          <a
            key={r.name}
            href="#r"
            className="grid gap-3 rounded-xl border bg-card px-3.5 py-3 hover:bg-accent/40"
          >
            <span className="flex items-center gap-2">
              <span className="font-mono text-sm font-semibold">{r.name}</span>
            </span>
            <Chain steps={r.steps} small />
            <span className="flex justify-between text-xs text-muted-foreground tabular-nums">
              <span>{r.jobs} jobs</span>
              <span>{r.spend}</span>
            </span>
          </a>
        ))}
        <button
          type="button"
          className="flex items-center justify-center gap-2 rounded-xl border border-dashed text-sm text-muted-foreground hover:bg-card"
        >
          <PlusIcon aria-hidden className="size-4" />
          New router
        </button>
      </div>
      <div className="rounded-xl border bg-card">
        <div className="flex justify-between border-b px-4 py-2 text-xs text-muted-foreground">
          <span>Repo, workflow, job</span>
          <span className="w-44">Router</span>
        </div>
        {TREE.map((n, i) => {
          const leaf = n.depth === 2;
          return (
            <div
              key={i}
              className={cn(
                "relative flex h-10 items-center border-b px-4 text-[13px] last:border-b-0",
                n.depth === 0 && "bg-accent/30",
              )}
            >
              <span
                className="flex min-w-0 flex-1 items-center gap-1.5"
                style={{ paddingLeft: n.depth * 22 }}
              >
                {leaf ? (
                  <span className="size-3.5" />
                ) : (
                  <ChevronRightIcon
                    aria-hidden
                    className={cn("size-3.5 text-muted-foreground", n.open && "rotate-90")}
                  />
                )}
                <span className={cn(n.depth === 0 && "font-semibold")}>{n.name}</span>
              </span>
              {n.file && (
                <span className="mr-5 font-mono text-xs text-muted-foreground">{n.file}</span>
              )}
              <span
                className={cn(
                  "flex w-44 items-center gap-1.5",
                  mono,
                  !n.set && "font-normal text-muted-foreground",
                )}
              >
                {n.router}
                {n.set !== "file" && (
                  <ChevronDownIcon aria-hidden className="size-3.5 opacity-60" />
                )}
              </span>
              {menu && n.name === "build" && <Menu />}
            </div>
          );
        })}
      </div>
    </section>
  );
}
function Menu() {
  return (
    <div className="absolute top-9 right-4 z-10 w-72 rounded-lg border bg-popover p-1 shadow-xl">
      {ROUTERS.map((r) => (
        <div
          key={r.name}
          className={cn(
            "flex items-center gap-2 rounded-md px-2 py-2",
            r.name === "lite" && "bg-accent",
          )}
        >
          <span className={cn(mono, "flex-1")}>{r.name}</span>
          <Chain steps={r.steps} small />
          <CheckIcon aria-hidden className={cn("size-4 text-go", !r.isDefault && "invisible")} />
        </div>
      ))}
      <div className="mt-1 flex items-center gap-2 border-t px-2 pt-2.5 pb-1.5 text-[13px]">
        <PlusIcon aria-hidden className="size-4 text-go" />
        New router for build
      </div>
    </div>
  );
}

// Round 2: always one router, picked from its name or a tab.
const AGENTS: RunnerStep[] = S([
  { key: "machine" },
  { key: "github", limit: { percent: 100 } },
  { key: "ubicloud", spendLimit: { usd: 20 } },
]);
const PRESETS = [
  { name: "macos", line: "iOS and Mac builds", steps: ROUTERS[4]!.steps },
  { name: "release", line: "Deploys that can't wait", steps: ROUTERS[1]!.steps },
  { name: "agents", line: "Agents, up to $20", steps: AGENTS },
  { name: "lite", line: "Checks that stay free", steps: ROUTERS[2]!.steps },
  { name: "heavy", line: "Big builds and e2e", steps: ROUTERS[3]!.steps },
];
function MiniOrder({ steps }: { steps: RunnerStep[] }) {
  return (
    <ol className="grid gap-1.5">
      {steps.map((s, i) => (
        <li key={i} className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="w-2 font-mono text-[11px]">{i + 1}</span>
          <ProviderMark provider={s.key} className="size-4 rounded-[4px]" />
          {NAMES[s.key]}
        </li>
      ))}
    </ol>
  );
}
function Presets() {
  return (
    <section className="mt-3">
      <h2 className="mb-3 text-sm font-semibold">Add a router for</h2>
      <div className="grid grid-cols-5 gap-2.5">
        {PRESETS.map((p) => (
          <button
            key={p.name}
            type="button"
            className="flex flex-col gap-3 rounded-lg border border-dashed px-3 py-3 text-left hover:bg-card"
          >
            <span className="grid gap-1">
              <span className="flex items-center justify-between">
                <span className={mono}>{p.name}</span>
                <PlusIcon aria-hidden className="size-4 text-go" />
              </span>
              <span className="text-[13px] text-muted-foreground">{p.line}</span>
            </span>
            <MiniOrder steps={p.steps} />
          </button>
        ))}
      </div>
    </section>
  );
}
function Rail({ r, only }: { r: Sample; only?: boolean }) {
  return (
    <>
      {!r.isDefault && <Snippet name={r.name} />}
      <section className="grid gap-1.5">
        <h2 className={RAIL_HEADING}>Past 7 days</h2>
        <p className={RAIL_LINE}>
          <span>{only ? "2,000" : r.jobs} jobs</span>
          <span className={RAIL_ASIDE}>{only ? "$9.26" : r.spend}</span>
        </p>
      </section>
      {r.isDefault && (
        <section className="grid gap-1.5">
          <h2 className={RAIL_HEADING}>Repos</h2>
          <p className={RAIL_LINE}>
            <span>4 of 6 routed</span>
            <span className="text-go">Route a repo</span>
          </p>
        </section>
      )}
    </>
  );
}
function Switcher({ r, open }: { r: Sample; open?: boolean }) {
  return (
    <div className="relative -ml-2.5">
      <button
        type="button"
        className={cn(
          "flex items-center gap-2 rounded-md px-2.5 py-1 text-[21px] leading-tight font-bold tracking-[-0.01em] hover:bg-accent",
          open && "bg-accent",
        )}
      >
        {r.name}
        <ChevronDownIcon aria-hidden className="size-5 text-muted-foreground" />
      </button>
      {open && (
        <div className="absolute top-11 left-0 z-20 w-[25rem] rounded-lg border bg-popover p-1 shadow-xl">
          {ROUTERS.map((x) => (
            <div
              key={x.name}
              className={cn(
                "grid grid-cols-[1rem_5rem_1fr_auto] items-center gap-3 rounded-md px-2.5 py-2.5",
                x.name === "lite" && "bg-accent",
              )}
            >
              <CheckIcon
                aria-hidden
                className={cn("size-4 text-go", x.name !== r.name && "invisible")}
              />
              <span className={mono}>{x.name}</span>
              <Chain steps={x.steps} small />
              <span className="text-xs text-muted-foreground tabular-nums">{x.jobs} jobs</span>
            </div>
          ))}
          <div className="mt-1 flex items-center gap-3 border-t px-2.5 pt-3 pb-2 text-[13px]">
            <PlusIcon aria-hidden className="size-4 text-go" />
            New router
          </div>
        </div>
      )}
    </div>
  );
}
function One({
  r,
  loaded,
  only,
  open,
  tabs,
}: {
  r: Sample;
  loaded: Loaded;
  only?: boolean;
  open?: boolean;
  tabs?: boolean;
}) {
  const list = only ? [r] : ROUTERS;
  return (
    <section>
      <header className="mb-6 flex items-center justify-between gap-3">
        {tabs ? (
          <h1 className="text-[21px] leading-tight font-bold tracking-[-0.01em]">Router</h1>
        ) : (
          <Switcher r={r} open={open} />
        )}
        <div className="flex gap-2">
          <Button size="sm" variant="outline">
            <Settings2Icon aria-hidden />
            Settings
          </Button>
          <NewRouter />
        </div>
      </header>
      {tabs && (
        <div className="mb-6 flex gap-6 border-b">
          {list.map((x) => (
            <button
              key={x.name}
              type="button"
              className={cn(
                "-mb-px border-b-2 border-transparent pb-2.5 font-mono text-[13px] text-muted-foreground",
                x.name === r.name && "border-go font-semibold text-foreground",
              )}
            >
              {x.name}
            </button>
          ))}
        </div>
      )}
      <Order
        r={r}
        loaded={loaded}
        below={only ? <Presets /> : <UsedBy r={r} />}
        aside={<Rail r={r} only={only} />}
      />
    </section>
  );
}
function CreateTwo({ loaded }: { loaded: Loaded }) {
  const plain =
    "flex flex-1 flex-col justify-center gap-1.5 rounded-lg border px-3.5 py-2.5 text-left text-[13px] font-semibold";
  return (
    <>
      <One r={ROUTERS[0]!} loaded={loaded} />
      <Dialog open>
        <DialogContent className="sm:max-w-3xl" onOpenAutoFocus={(e) => e.preventDefault()}>
          <div className="grid gap-5">
            <DialogHeader>
              <DialogTitle>New router</DialogTitle>
            </DialogHeader>
            <label className="grid gap-2 text-sm font-medium">
              Name
              <Input defaultValue="macos" className="font-mono" />
            </label>
            <div className="grid gap-2">
              <span className="text-sm font-medium">Start with</span>
              <div className="grid grid-cols-3 gap-2.5">
                <div className="flex flex-col gap-2.5">
                  <button type="button" className={plain}>
                    Empty
                  </button>
                  <button type="button" className={plain}>
                    Copy of default
                    <Chain steps={ROUTERS[0]!.steps} small />
                  </button>
                </div>
                {PRESETS.map((c, i) => (
                  <button
                    key={c.name}
                    type="button"
                    className={cn(
                      "flex flex-col gap-3 rounded-lg border px-3.5 py-3 text-left",
                      i === 0 && "border-go bg-go/10",
                    )}
                  >
                    <span className="grid gap-0.5">
                      <span className="flex justify-between">
                        <span className={mono}>{c.name}</span>
                        {i === 0 && <CheckIcon aria-hidden className="size-4 text-go" />}
                      </span>
                      <span className="text-[13px] text-muted-foreground">{c.line}</span>
                    </span>
                    <MiniOrder steps={c.steps} />
                  </button>
                ))}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline">Cancel</Button>
              <Button>Create router</Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

// Round 3: how to use the router you're looking at.
type Row = { repo: string; file: string; jobs: string; week: string; last: string };
const USED: Record<string, Row[]> = {
  default: [
    {
      repo: "acme/app",
      file: "ci.yml",
      jobs: "build, test, typecheck",
      week: "1,284",
      last: "2m ago",
    },
    { repo: "acme/app", file: "e2e.yml", jobs: "e2e", week: "212", last: "14m ago" },
    { repo: "acme/api", file: "docker.yml", jobs: "image", week: "318", last: "41m ago" },
    { repo: "acme/api", file: "nightly.yml", jobs: "load, backup", week: "14", last: "9h ago" },
    { repo: "acme/site", file: "ci.yml", jobs: "build, lint, links", week: "172", last: "1d ago" },
  ],
  macos: [
    { repo: "acme/ios", file: "ci.yml", jobs: "build, test", week: "41", last: "12m ago" },
    { repo: "acme/ios", file: "testflight.yml", jobs: "archive", week: "4", last: "1d ago" },
    { repo: "acme/app", file: "desktop.yml", jobs: "build-mac", week: "7", last: "3h ago" },
  ],
};
const USED_ROW =
  "grid grid-cols-[6rem_8rem_minmax(0,1fr)_4.5rem_5rem_1rem] items-center gap-x-4 px-4";
function UsedTable({ name }: { name: string }) {
  return (
    <section className="rounded-xl border bg-card">
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="text-sm font-semibold">Used by</h2>
        <Button size="xs" variant="outline">
          <PlusIcon aria-hidden />
          Use in a workflow
        </Button>
      </div>
      <div className={cn(USED_ROW, "border-t py-2 text-xs text-muted-foreground")}>
        <span>Repo</span>
        <span>Workflow</span>
        <span>Jobs</span>
        <span className="text-right">Runs, 7d</span>
        <span className="text-right">Last run</span>
        <span />
      </div>
      {USED[name]!.map((u) => (
        <div key={u.repo + u.file} className={cn(USED_ROW, "border-t py-2.5 text-[13px]")}>
          <span>{u.repo}</span>
          <span className="font-mono text-xs">{u.file}</span>
          <span className="truncate text-muted-foreground">{u.jobs}</span>
          <span className="text-right tabular-nums">{u.week}</span>
          <span className="text-right text-muted-foreground tabular-nums">{u.last}</span>
          <ChevronRightIcon aria-hidden className="size-4 text-muted-foreground" />
        </div>
      ))}
    </section>
  );
}
function Tick({ on }: { on?: boolean }) {
  return (
    <span
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
        on ? "border-go bg-go text-background" : "border-muted-foreground/60",
      )}
    >
      {on && <CheckIcon aria-hidden className="size-3" strokeWidth={3} />}
    </span>
  );
}
const PICK = [
  {
    file: "ci.yml",
    jobs: [
      ["build", "macos-15", 1],
      ["test", "macos-15", 1],
      ["lint", "ubuntu-latest", 0],
    ],
  },
  { file: "testflight.yml", jobs: [["archive", "macos-15-xlarge", 0]] },
] as const;
const PROMPT = `Send these GitHub Actions jobs in acme/ios to the RelayRunner router "macos":
- ci.yml: build, test

1. Work in a checkout of acme/ios, on a new branch named relayrunner/macos-router.
2. Add a relay job with "router: macos" and "os: macos" for each job, and point its runs-on at the relay's output. If a job already has a relay, only add the router.
3. Check the workflows with actionlint.
4. Show me the diff. When I approve, open a PR.

Details: the relayrunner-route-jobs skill (npx skills add relayrunner/relayrunner)`;
const DIFF = `  jobs:
+   relay:
+     uses: relayrunner/actions/.github/workflows/relay.yml@v1
+     with:
+       router: macos
+       jobs: |
+         build: { os: macos }
+         test: { os: macos }
+
    build:
-     runs-on: macos-15
+     needs: relay
+     runs-on: \${{ fromJSON(needs.relay.outputs.runners).build }}
      steps:
  …
    test:
-     runs-on: macos-15
+     needs: relay
+     runs-on: \${{ fromJSON(needs.relay.outputs.runners).test }}`;
function UsePanel({ tab }: { tab: "agent" | "file" }) {
  return (
    <section className="overflow-hidden rounded-xl border bg-card">
      <h2 className="px-4 py-3 text-sm font-semibold">Use this router</h2>
      <div className="grid grid-cols-[15rem_minmax(0,1fr)] border-t">
        <div className="border-r p-4">
          <button
            type="button"
            className="flex h-8 w-full items-center gap-2 rounded-md border px-2.5 text-[13px]"
          >
            <FolderGit2Icon aria-hidden className="size-3.5 text-muted-foreground" />
            acme/ios
            <ChevronDownIcon aria-hidden className="ml-auto size-3.5 text-muted-foreground" />
          </button>
          {PICK.map((w) => (
            <div key={w.file} className="mt-4 grid gap-2.5">
              <span className="font-mono text-xs text-muted-foreground">{w.file}</span>
              {w.jobs.map(([job, label, on]) => (
                <span key={job} className="flex items-center gap-2.5 text-[13px]">
                  <Tick on={!!on} />
                  {job}
                  <span className="ml-auto text-xs text-muted-foreground">{label}</span>
                </span>
              ))}
            </div>
          ))}
        </div>
        <div className="flex min-w-0 flex-col p-4">
          <div className="mb-3 flex items-center gap-1">
            {(["agent", "file"] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={cn(
                  "rounded-md px-2.5 py-1 text-[13px] text-muted-foreground",
                  t === tab && "bg-accent font-medium text-foreground",
                )}
              >
                {t === "agent" ? "Agent prompt" : "Workflow change"}
              </button>
            ))}
            <Button size="sm" className="ml-auto">
              <CopyIcon aria-hidden />
              {tab === "agent" ? "Copy prompt" : "Copy change"}
            </Button>
          </div>
          <pre className="flex-1 rounded-md border border-border/60 bg-[var(--rr-bg-deep)] py-3 font-mono text-[12px] leading-[1.6] whitespace-pre-wrap text-[var(--rr-ink-2)]">
            {tab === "agent" ? (
              <span className="block px-3.5">{PROMPT}</span>
            ) : (
              DIFF.split("\n").map((l, i) => (
                <span
                  key={i}
                  className={cn(
                    "block px-3.5",
                    l[0] === "+" && "bg-go/10 text-go",
                    l[0] === "-" && "bg-destructive/10 text-destructive",
                  )}
                >
                  {l || " "}
                </span>
              ))
            )}
          </pre>
        </div>
      </div>
    </section>
  );
}
function NoUse() {
  return (
    <section className="flex items-center justify-between rounded-xl border bg-card px-4 py-3">
      <h2 className="text-sm font-semibold">Used by</h2>
      <span className="text-[13px] text-muted-foreground">No workflows yet</span>
    </section>
  );
}
const JOB_ROW =
  "grid grid-cols-[1rem_6rem_8rem_minmax(0,1fr)_8.5rem_4.5rem] items-center gap-x-4 px-4";
const OFF: [string, string, string, string, string, boolean][] = [
  ["acme/ios", "nightly.yml", "ui-tests", "macos-15-xlarge", "7", true],
  ["acme/ios", "nightly.yml", "snapshots", "macos-15", "7", true],
  ["acme/app", "release.yml", "notarize", "macos-15", "3", false],
  ["acme/sdk", "ci.yml", "swift", "macos-15", "26", false],
];
function JobsCard() {
  return (
    <section className="overflow-hidden rounded-xl border bg-card">
      <div className={cn(JOB_ROW, "py-2 text-xs text-muted-foreground")}>
        <span />
        <span>Repo</span>
        <span>Workflow</span>
        <span>Job</span>
        <span>Runs on</span>
        <span className="text-right">Runs, 7d</span>
      </div>
      <h2 className="border-t bg-accent/30 px-4 py-2 text-[13px] font-semibold">Using macos</h2>
      {USED.macos!.flatMap((u) =>
        u.jobs.split(", ").map((job) => (
          <div key={u.file + job} className={cn(JOB_ROW, "border-t py-2.5 text-[13px]")}>
            <CheckIcon aria-hidden className="size-4 text-go" />
            <span>{u.repo}</span>
            <span className="font-mono text-xs">{u.file}</span>
            <span>{job}</span>
            <span className="font-mono text-xs text-go">macos</span>
            <span className="text-right tabular-nums">{u.week}</span>
          </div>
        )),
      )}
      <h2 className="border-t bg-accent/30 px-4 py-2 text-[13px] font-semibold">
        Other macOS jobs
      </h2>
      {OFF.map(([repo, file, job, label, week, on]) => (
        <div key={job} className={cn(JOB_ROW, "border-t py-2.5 text-[13px]")}>
          <Tick on={on} />
          <span>{repo}</span>
          <span className="font-mono text-xs">{file}</span>
          <span>{job}</span>
          <span className="font-mono text-xs text-muted-foreground">{label}</span>
          <span className="text-right tabular-nums">{week}</span>
        </div>
      ))}
      <div className="flex items-center gap-2 border-t bg-accent/30 px-4 py-2.5">
        <span className="flex-1 text-[13px]">2 jobs picked</span>
        <Button size="sm" variant="outline">
          <FileCodeIcon aria-hidden />
          Workflow change
        </Button>
        <Button size="sm">
          <CopyIcon aria-hidden />
          Copy agent prompt
        </Button>
      </div>
    </section>
  );
}
function Three({
  r,
  loaded,
  below,
  jobs = r.jobs,
  spend = r.spend,
  snippet,
}: {
  r: Sample;
  loaded: Loaded;
  below: ReactNode;
  jobs?: string;
  spend?: string;
  snippet?: boolean;
}) {
  return (
    <section>
      <header className="mb-6 flex items-center justify-between gap-3">
        <Switcher r={r} />
        <div className="flex gap-2">
          <Button size="sm" variant="outline">
            <Settings2Icon aria-hidden />
            Settings
          </Button>
          <NewRouter />
        </div>
      </header>
      <Order
        r={r}
        loaded={loaded}
        below={<div className="grid gap-5">{below}</div>}
        aside={
          <>
            {snippet && <Snippet name={r.name} />}
            <section className="grid gap-1.5">
              <h2 className={RAIL_HEADING}>Past 7 days</h2>
              <p className={RAIL_LINE}>
                <span>{jobs} jobs</span>
                <span className={RAIL_ASIDE}>{spend}</span>
              </p>
            </section>
          </>
        }
      />
    </section>
  );
}

// Round 4: the rail.
const SPLIT = [
  { key: "machine", jobs: 38, spend: "Free", color: "var(--rr-go)" },
  { key: "groundbox", jobs: 12, spend: "$2.64", color: "#f0834a" },
  { key: "instabox", jobs: 2, spend: "$0.48", color: "#8b93a1" },
] as const;
const DAYS: [string, number, number, number][] = [
  ["S", 2, 0, 0],
  ["S", 1, 0, 0],
  ["M", 7, 3, 1],
  ["T", 8, 2, 0],
  ["W", 6, 3, 1],
  ["T", 9, 2, 0],
  ["F", 5, 2, 0],
];
function WeekRail() {
  return (
    <>
      <section className="grid gap-4">
        <div className="flex items-baseline justify-between">
          <h2 className={RAIL_HEADING}>Past 7 days</h2>
        </div>
        <p className="flex items-baseline justify-between">
          <span className="text-2xl font-semibold tabular-nums">
            52 <span className="text-sm font-normal text-muted-foreground">jobs</span>
          </span>
          <span className="text-sm text-muted-foreground tabular-nums">$3.12</span>
        </p>
        <div className="grid grid-cols-7 gap-1.5">
          {DAYS.map((d, i) => (
            <div key={i} className="grid gap-1.5">
              <div className="flex h-20 flex-col-reverse gap-0.5">
                {SPLIT.map((x, j) => {
                  const v = d[j + 1] as number;
                  return v ? (
                    <span
                      key={x.key}
                      className="rounded-[2px]"
                      style={{ height: v * 6.5, background: x.color }}
                    />
                  ) : null;
                })}
              </div>
              <span className="text-center text-[11px] text-muted-foreground">{d[0]}</span>
            </div>
          ))}
        </div>
      </section>
      <section className="grid gap-2.5">
        <h2 className={RAIL_HEADING}>Where they ran</h2>
        {SPLIT.map((x) => (
          <p key={x.key} className="flex items-center gap-2 text-[13px]">
            <span className="size-2 rounded-[2px]" style={{ background: x.color }} />
            <span className="flex-1">{NAMES[x.key]}</span>
            <span className="tabular-nums">{x.jobs}</span>
            <span className="w-12 text-right text-muted-foreground tabular-nums">{x.spend}</span>
          </p>
        ))}
      </section>
      <section className="grid gap-1.5">
        <h2 className={RAIL_HEADING}>Couldn't run</h2>
        <p className={RAIL_LINE}>
          <span>None</span>
        </p>
      </section>
    </>
  );
}
const LATEST: [string, string, string, string, string, boolean?][] = [
  ["machine", "build", "acme/ios", "now", "Running", true],
  ["machine", "test", "acme/ios", "now", "Running", true],
  ["groundbox", "build-mac", "acme/app", "3h", "Self-hosted was busy"],
  ["machine", "build", "acme/ios", "4h", ""],
  ["machine", "test", "acme/ios", "4h", ""],
  ["groundbox", "test", "acme/ios", "6h", "Self-hosted was busy"],
  ["instabox", "archive", "acme/ios", "1d", "Groundbox was full"],
  ["machine", "build", "acme/ios", "1d", ""],
];
function LatestRail() {
  return (
    <section className="grid">
      <div className="mb-1 flex items-baseline justify-between">
        <h2 className={RAIL_HEADING}>Latest jobs</h2>
        <span className="text-xs text-muted-foreground">52 this week</span>
      </div>
      {LATEST.map(([key, job, repo, ago, why, live], i) => (
        <div key={i} className="flex gap-2.5 border-b py-2.5 last:border-b-0">
          <ProviderMark provider={key as RunnerKey} />
          <div className="grid min-w-0 flex-1 text-[13px]">
            <span className="flex justify-between gap-2">
              <span className="truncate">
                {job} <span className="text-muted-foreground">{repo}</span>
              </span>
              <span className={cn("shrink-0 text-xs", live ? "text-go" : "text-muted-foreground")}>
                {live ? "Running" : ago}
              </span>
            </span>
            {why && !live && <span className="text-xs text-muted-foreground">{why}</span>}
          </div>
        </div>
      ))}
      <span className="pt-2.5 text-[13px] text-go">All activity</span>
    </section>
  );
}
function Four({
  r,
  loaded,
  below,
  aside,
  jobs,
  week,
}: {
  r: Sample;
  loaded: Loaded;
  below: ReactNode;
  aside?: ReactNode;
  jobs?: number[];
  week?: string;
}) {
  protoJobs.now = jobs ?? [];
  return (
    <section>
      <header className="mb-6 flex items-center gap-4">
        <Switcher r={r} />
        {week && (
          <span className="mt-0.5 text-[13px] text-muted-foreground tabular-nums">{week}</span>
        )}
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline">
            <Settings2Icon aria-hidden />
            Settings
          </Button>
          <NewRouter />
        </div>
      </header>
      <Order
        r={r}
        loaded={loaded}
        below={<div className="grid gap-5">{below}</div>}
        aside={aside}
      />
    </section>
  );
}

// Round 5: I1's rail on every router.
type Part = { name: string; color: string; jobs: string; spend?: string; days: number[] };
type Week = {
  heading: string;
  total: string;
  spend?: string;
  split: string;
  parts: Part[];
  failed?: [string, string][];
  repos?: [string, string][];
};
const GREY = "var(--rr-idle)";
const WEEKS: Record<string, Week> = {
  default: {
    heading: "Past 7 days",
    total: "2,000",
    spend: "$9.26",
    split: "Where they ran",
    parts: [
      {
        name: "Self-hosted",
        color: "var(--rr-go)",
        jobs: "1,494",
        spend: "Free",
        days: [104, 88, 255, 284, 268, 297, 198],
      },
      {
        name: "GitHub-hosted",
        color: "#c9d1d9",
        jobs: "41",
        spend: "Free",
        days: [0, 0, 9, 10, 9, 11, 2],
      },
      {
        name: "Blacksmith",
        color: "var(--color-blacksmith)",
        jobs: "446",
        spend: "$9.25",
        days: [16, 8, 88, 94, 92, 94, 54],
      },
      {
        name: "Ubicloud",
        color: "var(--color-ubicloud)",
        jobs: "2",
        spend: "$0.01",
        days: [0, 0, 0, 0, 2, 0, 0],
      },
    ],
    failed: [
      ["Not in the runner group", "14"],
      ["No machine online", "3"],
    ],
  },
  macos: {
    heading: "Past 7 days",
    total: "52",
    spend: "$3.12",
    split: "Where they ran",
    parts: [
      {
        name: "Self-hosted",
        color: "var(--rr-go)",
        jobs: "38",
        spend: "Free",
        days: [2, 1, 7, 8, 6, 9, 5],
      },
      {
        name: "Groundbox",
        color: "var(--color-groundbox)",
        jobs: "12",
        spend: "$2.64",
        days: [0, 0, 3, 2, 3, 2, 2],
      },
      {
        name: "InstaBox",
        color: "#8b93a1",
        jobs: "2",
        spend: "$0.48",
        days: [0, 0, 1, 0, 1, 0, 0],
      },
    ],
    failed: [],
  },
  fresh: {
    heading: "macOS jobs, past 7 days",
    total: "52",
    split: "Where they run now",
    parts: [
      { name: "macos-15", color: GREY, jobs: "48", days: [2, 1, 10, 9, 9, 10, 7] },
      { name: "macos-15-xlarge", color: "#8b93a1", jobs: "4", days: [0, 0, 1, 1, 1, 1, 0] },
    ],
    repos: [
      ["acme/ios", "45"],
      ["acme/app", "7"],
    ],
  },
};
function Rail5({ week: w }: { week: Week }) {
  const max = Math.max(
    ...[0, 1, 2, 3, 4, 5, 6].map((d) => w.parts.reduce((n, x) => n + x.days[d]!, 0)),
  );
  return (
    <>
      <section className="grid gap-2">
        <h2 className={RAIL_HEADING}>{w.heading}</h2>
        <p className="flex items-baseline justify-between">
          <span className="text-2xl font-semibold tabular-nums">
            {w.total} <span className="text-sm font-normal text-muted-foreground">jobs</span>
          </span>
          <span className="text-sm text-muted-foreground tabular-nums">{w.spend}</span>
        </p>
        <div className="mt-1 mb-1 grid grid-cols-7 gap-1.5">
          {["S", "S", "M", "T", "W", "T", "F"].map((d, i) => (
            <div key={i} className="grid gap-1.5">
              <div className="flex h-20 flex-col-reverse gap-0.5">
                {w.parts.map((x) =>
                  x.days[i] ? (
                    <span
                      key={x.name}
                      className="shrink-0 rounded-[2px]"
                      style={{ height: Math.max(2, (x.days[i]! / max) * 74), background: x.color }}
                    />
                  ) : null,
                )}
              </div>
              <span className="text-center text-[11px] text-muted-foreground">{d}</span>
            </div>
          ))}
        </div>
      </section>
      <section className="grid gap-2.5">
        <h2 className={RAIL_HEADING}>{w.split}</h2>
        {w.parts.map((x) => (
          <p key={x.name} className="flex items-center gap-2 text-[13px]">
            <span className="size-2 rounded-[2px]" style={{ background: x.color }} />
            <span className="flex-1">{x.name}</span>
            <span className="tabular-nums">{x.jobs}</span>
            {x.spend && (
              <span className="w-12 text-right text-muted-foreground tabular-nums">{x.spend}</span>
            )}
          </p>
        ))}
      </section>
      {w.failed && (
        <section className="grid gap-2.5">
          <h2 className={RAIL_HEADING}>Couldn't run</h2>
          {w.failed.length === 0 && <p className="text-[13px]">None</p>}
          {w.failed.map(([why, n]) => (
            <p key={why} className="flex items-center gap-2 text-[13px]">
              <span className="size-2 rounded-[2px] bg-[var(--rr-del)]" />
              <span className="flex-1">{why}</span>
              <span className="tabular-nums">{n}</span>
              <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
            </p>
          ))}
        </section>
      )}
      {w.repos && (
        <section className="grid gap-2.5">
          <h2 className={RAIL_HEADING}>In these repos</h2>
          {w.repos.map(([repo, n]) => (
            <p key={repo} className="flex items-center gap-2 text-[13px]">
              <FolderGit2Icon aria-hidden className="size-3.5 text-muted-foreground" />
              <span className="flex-1">{repo}</span>
              <span className="tabular-nums">{n}</span>
            </p>
          ))}
        </section>
      )}
    </>
  );
}

/** B: the routers in the sidebar, under Router. */
export function ProtoSidebar() {
  const on = PROTO === "b2" ? "release" : "default";
  return (
    <div className="mb-1 ml-[1.15rem] grid gap-0.5 border-l border-sidebar-border pl-2">
      {ROUTERS.map((r) => (
        <a
          key={r.name}
          href="#r"
          className={cn(
            "flex items-center justify-between rounded-md px-2.5 py-1.5 font-mono text-[13px] text-sidebar-foreground",
            r.name === on && "bg-sidebar-accent text-sidebar-accent-foreground",
          )}
        >
          {r.name}
        </a>
      ))}
      <button
        type="button"
        className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-[13px] text-go"
      >
        <PlusIcon aria-hidden className="size-3.5" />
        New router
      </button>
    </div>
  );
}

export function RouterProto({ loaded }: { loaded: Loaded }) {
  switch (PROTO) {
    case "e1":
      return <One r={ROUTERS[0]!} loaded={loaded} only />;
    case "e2":
      return <One r={ROUTERS[1]!} loaded={loaded} />;
    case "e3":
      return <One r={ROUTERS[0]!} loaded={loaded} open />;
    case "e4":
      return <CreateTwo loaded={loaded} />;
    case "e5":
      return <One r={ROUTERS[4]!} loaded={loaded} />;
    case "g1":
      return (
        <Three
          r={ROUTERS[0]!}
          loaded={loaded}
          jobs="2,000"
          spend="$9.26"
          below={
            <>
              <UsedTable name="default" />
              <Presets />
            </>
          }
        />
      );
    case "g2":
      return (
        <Three
          r={ROUTERS[4]!}
          loaded={loaded}
          jobs="0"
          spend="$0.00"
          below={
            <>
              <UsePanel tab="agent" />
              <NoUse />
            </>
          }
        />
      );
    case "g3":
      return (
        <Three
          r={ROUTERS[4]!}
          loaded={loaded}
          jobs="0"
          spend="$0.00"
          below={
            <>
              <UsePanel tab="file" />
              <NoUse />
            </>
          }
        />
      );
    case "g4":
      return <Three r={ROUTERS[4]!} loaded={loaded} snippet below={<UsedTable name="macos" />} />;
    case "h1":
      return <Three r={ROUTERS[4]!} loaded={loaded} snippet below={<JobsCard />} />;
    case "i1":
      return (
        <Four
          r={ROUTERS[4]!}
          loaded={loaded}
          below={<UsedTable name="macos" />}
          aside={<WeekRail />}
        />
      );
    case "i2":
      return (
        <Four
          r={ROUTERS[4]!}
          loaded={loaded}
          below={<UsedTable name="macos" />}
          aside={<LatestRail />}
        />
      );
    case "i3":
      return (
        <Four
          r={ROUTERS[4]!}
          loaded={loaded}
          below={<UsedTable name="macos" />}
          jobs={[38, 12, 2]}
          week="52 jobs this week · $3.12"
        />
      );
    case "i4":
      return (
        <Four
          r={ROUTERS[4]!}
          loaded={loaded}
          below={
            <>
              <UsePanel tab="agent" />
              <NoUse />
            </>
          }
          jobs={[0, 0, 0]}
        />
      );
    case "j1":
      return (
        <Four
          r={ROUTERS[0]!}
          loaded={loaded}
          below={
            <>
              <UsedTable name="default" />
              <Presets />
            </>
          }
          aside={<Rail5 week={WEEKS.default!} />}
        />
      );
    case "j2":
      return (
        <Four
          r={ROUTERS[4]!}
          loaded={loaded}
          below={<UsedTable name="macos" />}
          aside={<Rail5 week={WEEKS.macos!} />}
        />
      );
    case "j3":
      return (
        <Four
          r={ROUTERS[4]!}
          loaded={loaded}
          below={
            <>
              <UsePanel tab="agent" />
              <NoUse />
            </>
          }
          aside={<Rail5 week={WEEKS.fresh!} />}
        />
      );
    case "f1":
      return <One r={ROUTERS[0]!} loaded={loaded} only tabs />;
    case "f2":
      return <One r={ROUTERS[1]!} loaded={loaded} tabs />;
    case "a1":
      return <List />;
    case "a2":
      return <Detail r={ROUTERS[1]!} loaded={loaded} crumb />;
    case "a3":
      return <Create />;
    case "a4":
      return <FirstTime />;
    case "b1":
      return <Detail r={ROUTERS[0]!} loaded={loaded} />;
    case "b2":
      return <Detail r={ROUTERS[1]!} loaded={loaded} />;
    case "c1":
      return <Lanes />;
    case "d1":
      return <Jobs />;
    default:
      return <Jobs menu />;
  }
}
