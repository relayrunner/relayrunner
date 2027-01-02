// The Router page's Used by table: the workflows whose jobs use the order on show, each opening to
// its jobs with the size each one gets and the runner it tries first.
import type { RouterUse, RouterUseJob, RouterWeek } from "@relayrunner/api-types";
import { AUTO_SIZES } from "@relayrunner/providers";
import { RUNNER_KEYS, RUNNER_LABELS, type RunnerKey } from "@relayrunner/runner-order";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PlusIcon,
  SearchIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";
import { ProviderMark } from "@/components/providers";
import { RunLink } from "@/components/run-link";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { timeAgo } from "@/lib/activity";
import { type AutoJob, COUNT_DOCS } from "@/lib/auto-jobs";
import { useIsPublicRepo } from "@/lib/public-repos";
import { cn, exact, withoutOwner } from "@/lib/utils";

/** How many workflows show before "All N workflows", and before the search does. */
const FIRST = 8;

// On a phone a row takes two lines: the repo and workflow with the runs, then the jobs with the time.
const ROW =
  "grid grid-cols-[minmax(0,1fr)_auto_1rem] items-center gap-x-3 px-4 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.3fr)_4rem_4.5rem_1rem] sm:gap-x-4";

type Setting = Pick<AutoJob, "size" | "first">;

export function RouterUses({
  week,
  jobs,
  steps,
  installed,
  onChange,
  onUse,
  linked,
  byDefault,
  onUnlink,
}: {
  /** Undefined while it loads. */
  week: RouterWeek | undefined;
  /** The workspace's auto jobs, which hold each job's settings. */
  jobs: AutoJob[];
  /** The runners in the order, in order: the ones a job can try first. */
  steps: RunnerKey[];
  /** Runners outside the order to show as unavailable: the providers whose app is installed. */
  installed: RunnerKey[];
  onChange: (job: AutoJob, setting: Setting) => Promise<void>;
  /** Opens the panel that puts more jobs on this router. Null while it's open or has none to offer. */
  onUse: (() => void) | null;
  /** The repos whose jobs use this router when their workflow names none. */
  linked: string[];
  /** Whether jobs that name no router use this one. */
  byDefault: boolean;
  /** Asks to stop that for one. Null for someone who can't change routers. */
  onUnlink: ((repo: string) => void) | null;
}) {
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const uses = week?.uses ?? [];
  const many = uses.length > FIRST;
  const search = query.trim().toLowerCase();
  const shown = search
    ? uses.filter((use) => textOf(use).includes(search))
    : showAll
      ? uses
      : uses.slice(0, FIRST);

  return (
    <section
      aria-label="Used by"
      aria-busy={!week}
      className="grid min-w-0 overflow-hidden rounded-xl border bg-card"
    >
      <div className="flex min-h-13 items-center gap-3 px-4 py-2.5">
        <h2 className="text-sm font-semibold">Used by</h2>
        {week && uses.length === 0 && (
          <span className="ml-auto text-[13px] text-muted-foreground">No workflows yet</span>
        )}
        {many && (
          <label className="relative ml-auto w-48 min-w-0">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Find one of ${uses.length}`}
              aria-label="Find a repo, workflow or job"
              className="h-7 pl-7 text-xs md:text-xs"
            />
          </label>
        )}
        {onUse && uses.length > 0 && (
          <Button size="xs" variant="outline" className={cn(!many && "ml-auto")} onClick={onUse}>
            <PlusIcon aria-hidden />
            Use in a workflow
          </Button>
        )}
      </div>
      {byDefault && (
        <p className="border-t px-4 py-2.5 text-[13px] text-muted-foreground">
          Used when a job doesn't name a router
        </p>
      )}
      {linked.map((repo) => (
        <div key={repo} className="flex items-center gap-3 border-t px-4 py-2.5 text-[13px]">
          <p className="min-w-0 flex-1 break-words">
            <span className="font-medium">{repo}</span>{" "}
            <span className="text-muted-foreground">
              jobs use this router when their workflow doesn't name one
            </span>
          </p>
          {onUnlink && (
            <Button
              size="xs"
              variant="outline"
              aria-label={`Remove ${repo}`}
              // The question lists its jobs.
              disabled={!week}
              onClick={() => onUnlink(repo)}
            >
              Remove
            </Button>
          )}
        </div>
      ))}
      {!week && <div className="h-40 border-t" />}
      {uses.length > 0 && (
        <div className={cn(ROW, "border-t py-2 text-xs text-muted-foreground max-sm:hidden")}>
          <span>Repo</span>
          <span>Workflow</span>
          <span>Jobs</span>
          <span className="text-right">Runs, 7d</span>
          <span className="text-right">Last run</span>
        </div>
      )}
      {shown.map((use) => (
        <UseRow
          key={`${use.repositoryId}:${use.workflow}`}
          use={use}
          byId={byId}
          steps={steps}
          installed={installed}
          byDefault={byDefault}
          onChange={onChange}
        />
      ))}
      {search && shown.length === 0 && (
        <p className="border-t px-4 py-3 text-[13px] text-muted-foreground">
          Nothing matches “{query.trim()}”.
        </p>
      )}
      {many && !search && !showAll && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="border-t px-4 py-2 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          All {uses.length} workflows
        </button>
      )}
    </section>
  );
}

const textOf = (use: RouterUse) =>
  [use.repository, use.workflow, use.file, ...use.jobs.map((job) => job.name)]
    .join(" ")
    .toLowerCase();

function UseRow({
  use,
  byId,
  steps,
  installed,
  byDefault,
  onChange,
}: {
  use: RouterUse;
  byId: Map<number, AutoJob>;
  steps: RunnerKey[];
  installed: RunnerKey[];
  byDefault: boolean;
  onChange: (job: AutoJob, setting: Setting) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  // Machines never take a public repo's jobs.
  const publicRepo = useIsPublicRepo(use.repository);
  const allowed = (keys: RunnerKey[]) =>
    publicRepo ? keys.filter((key) => key !== "machine") : keys;
  const settingsOf = (job: RouterUseJob) =>
    job.autoJobId === null ? undefined : byId.get(job.autoJobId);
  const names = use.jobs.map((job) => job.name).join(", ");
  const stuck = use.jobs.some((job) => settingsOf(job)?.unstarted);

  return (
    <div className="border-t">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(
          ROW,
          "w-full gap-y-0.5 py-2.5 text-left text-[13px] outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        )}
      >
        <span className="flex min-w-0 items-baseline gap-2 sm:contents">
          <span className="truncate" title={use.repository}>
            {withoutOwner(use.repository)}
          </span>
          <span
            className="truncate font-mono text-xs max-sm:max-w-1/2 max-sm:shrink-0 max-sm:text-muted-foreground"
            title={use.workflow}
          >
            {use.file ?? use.workflow}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground max-sm:col-start-1 max-sm:row-start-2 max-sm:text-xs">
          {stuck && (
            <TriangleAlertIcon
              aria-label="A job didn't start"
              className="size-3.5 shrink-0 text-run"
            />
          )}
          <span className="truncate" title={names}>
            {names}
          </span>
        </span>
        <span className="text-right tabular-nums max-sm:col-start-2 max-sm:row-start-1">
          {exact(use.runs)}
          <span className="text-muted-foreground sm:hidden"> in 7d</span>
        </span>
        <span className="text-right whitespace-nowrap text-muted-foreground tabular-nums max-sm:col-start-2 max-sm:row-start-2 max-sm:text-xs">
          {timeAgo(use.lastAt)}
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-4 text-muted-foreground transition-transform max-sm:col-start-3 max-sm:row-span-2 max-sm:row-start-1",
            open && "rotate-90",
          )}
        />
      </button>
      {open && (
        <div className="grid border-t bg-muted/40 px-4 py-1">
          <div className={cn(JOB_ROW, "py-1.5 text-xs text-muted-foreground max-sm:hidden")}>
            <span>Job</span>
            <span className="text-right">Runs, 7d</span>
            <span className="pl-1.5 text-right sm:pr-6">vCPU</span>
            <span className="text-right sm:pr-6">Runs on</span>
          </div>
          {use.jobs.map((job) => {
            const settings = settingsOf(job);
            return (
              <JobRow
                key={job.name}
                job={job}
                file={use.file ?? use.workflow}
                settings={settings}
                steps={allowed(steps)}
                installed={allowed(installed)}
                byDefault={byDefault}
                onChange={(setting) => (settings ? onChange(settings, setting) : Promise.resolve())}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

// The vCPU and Runs on menus keep one width each, so every row's line up. On a phone the name takes
// its own line above them.
const JOB_ROW =
  "grid grid-cols-[minmax(0,1fr)_5.5rem_8.5rem] items-center gap-x-2 sm:grid-cols-[minmax(0,1fr)_4rem_5.5rem_8.5rem]";

function JobRow({
  job,
  file,
  settings,
  steps,
  installed,
  byDefault,
  onChange,
}: {
  job: RouterUseJob;
  file: string;
  /** Undefined for a job whose relay isn't known: its workflow file decides. */
  settings: AutoJob | undefined;
  steps: RunnerKey[];
  installed: RunnerKey[];
  byDefault: boolean;
  onChange: (setting: Setting) => Promise<void>;
}) {
  const { name } = job;
  const pinned = settings?.pinned;
  return (
    <div className={cn(JOB_ROW, "gap-y-1 border-t py-1.5 max-sm:nth-2:border-t-0")}>
      <span className="grid min-w-0 text-[13px] max-sm:col-span-2">
        <span className="truncate" title={job.shown ?? name}>
          {name}
        </span>
        {job.unnamed && !byDefault && (
          <span className="truncate text-xs text-muted-foreground">No router in {file}</span>
        )}
        {pinned && <span className="truncate text-xs text-muted-foreground">Set in {file}</span>}
        {settings?.unstarted && <Unstarted job={settings} unstarted={settings.unstarted} />}
      </span>
      <span className="text-right text-[13px] tabular-nums">
        {exact(job.runs)}
        <span className="text-muted-foreground sm:hidden"> in 7d</span>
      </span>
      {settings && (
        <>
          {pinned || settings.cpus !== null ? (
            // The relay's labels or its `cpus` input set the size in the workflow file.
            <Trigger label={`${name} size, set in ${file}`} disabled className="max-sm:col-start-2">
              <SizeText size={settings.cpus} />
            </Trigger>
          ) : (
            <SizeMenu
              name={name}
              size={settings.size}
              disabled={!settings.canEdit}
              onChange={(size) => onChange({ size, first: settings.first })}
            />
          )}
          {pinned ? (
            <Trigger label={`${name} runner`} disabled className="max-sm:col-start-3">
              <RunnerText runner={pinned[0] ?? null} more={pinned.length - 1} />
            </Trigger>
          ) : (
            <RunnerMenu
              name={name}
              first={settings.first}
              steps={steps}
              installed={installed}
              disabled={!settings.canEdit}
              onChange={(first) => onChange({ size: settings.size, first })}
            />
          )}
        </>
      )}
    </div>
  );
}

/** A matrix GitHub started none of: the run, and the `count` to check. */
function Unstarted({
  job,
  unstarted,
}: {
  job: AutoJob;
  unstarted: NonNullable<AutoJob["unstarted"]>;
}) {
  return (
    <span className="flex items-start gap-1 text-xs text-muted-foreground">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-run" />
      <span>
        Its matrix never started in{" "}
        <RunLink
          run={{ repositoryId: job.repositoryId, ...unstarted }}
          className="underline underline-offset-2 hover:text-foreground"
        >
          a recent run
        </RunLink>
        . Check that it has no more legs than{" "}
        <a
          href={COUNT_DOCS}
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2 hover:text-foreground"
        >
          its count of {unstarted.count}
        </a>
        .
      </span>
    </span>
  );
}

/** A job's size: Default (the workspace's) or a vCPU count. */
function SizeMenu({
  name,
  size,
  disabled,
  onChange,
}: {
  name: string;
  size: number | null;
  disabled: boolean;
  onChange: (size: number | null) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Trigger label={`${name} size`} className="max-sm:col-start-2">
          <SizeText size={size} />
        </Trigger>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <Choice checked={size === null} onSelect={() => onChange(null)}>
          Default
        </Choice>
        {AUTO_SIZES.map((each) => (
          <Choice key={each} checked={size === each} onSelect={() => onChange(each)}>
            {each} vCPU
          </Choice>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The runner a job tries first: the runner order, or one of the runners in it. */
function RunnerMenu({
  name,
  first,
  steps,
  installed,
  disabled,
  onChange,
}: {
  name: string;
  first: RunnerKey | null;
  steps: RunnerKey[];
  installed: RunnerKey[];
  disabled: boolean;
  onChange: (first: RunnerKey | null) => void;
}) {
  // A runner can only go first when it's in the order. Ones outside it show, unavailable; a job
  // already set to one keeps it until it changes.
  const outside = RUNNER_KEYS.filter(
    (key) => !steps.includes(key) && (installed.includes(key) || key === first),
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Trigger label={`${name} runner`} className="max-sm:col-start-3">
          <RunnerText runner={first} />
        </Trigger>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <Choice checked={first === null} onSelect={() => onChange(null)}>
          Runner order
          <span className="rounded-md bg-accent px-1.5 text-xs text-muted-foreground">Default</span>
        </Choice>
        {steps.map((key) => (
          <Choice key={key} checked={first === key} onSelect={() => onChange(key)}>
            <ProviderMark provider={key} />
            {RUNNER_LABELS[key]}
          </Choice>
        ))}
        {outside.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              Not in your runner order
            </DropdownMenuLabel>
            {outside.map((key) => (
              <Choice key={key} checked={first === key} disabled>
                <ProviderMark provider={key} />
                {RUNNER_LABELS[key]}
              </Choice>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Choice({
  checked,
  disabled,
  onSelect,
  children,
}: {
  checked: boolean;
  disabled?: boolean;
  onSelect?: () => void;
  children: React.ReactNode;
}) {
  return (
    <DropdownMenuItem disabled={disabled} onSelect={onSelect} className="text-[13px]">
      {children}
      {checked && <CheckIcon aria-label="Selected" className="ml-auto text-go" />}
    </DropdownMenuItem>
  );
}

// A quiet text menu, like the runner order's spend cap: the value and a chevron, no outline. It
// sits at its column's right edge so every row's chevrons line up, and its hover only covers the
// value. Disabled, it's the value alone, in the same spot.
function Trigger({
  label,
  disabled,
  children,
  className,
  ...props
}: React.ComponentProps<"button"> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      className={cn(
        "inline-flex h-6 w-fit max-w-full min-w-0 items-center justify-self-end gap-1 rounded px-1.5 text-left text-[13px] whitespace-nowrap hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60",
        className,
      )}
      {...props}
    >
      <span className="flex min-w-0 items-center gap-1.5">{children}</span>
      {/* Disabled, the chevron keeps its space so the value lines up with the menus above it. */}
      <ChevronDownIcon
        aria-hidden
        className={cn("size-3.5 shrink-0 opacity-60", disabled && "invisible")}
      />
    </button>
  );
}

function SizeText({ size }: { size: number | null }) {
  return size === null ? (
    <span className="text-muted-foreground">Default</span>
  ) : (
    <span>{size} vCPU</span>
  );
}

function RunnerText({ runner, more = 0 }: { runner: RunnerKey | null; more?: number }) {
  if (!runner) return <span className="text-muted-foreground">Runner order</span>;
  return (
    <>
      <ProviderMark provider={runner} className="size-4 rounded-[4px]" />
      <span className="truncate">{RUNNER_LABELS[runner]}</span>
      {more > 0 && <span className="text-muted-foreground">+{more}</span>}
    </>
  );
}
