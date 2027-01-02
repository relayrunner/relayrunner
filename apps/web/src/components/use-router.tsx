// The Router page's "Use this router" panel: pick a repo and its jobs, then copy a prompt for a coding
// agent, or the workflow change itself.
import { CopyIcon, FolderGit2Icon, LoaderCircleIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { PublicRepoMark } from "@/components/public-repo";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  changeText,
  type ChangeLine,
  defaultPicks,
  jobKey,
  type OpenRepo,
  pickedFrom,
  routePrompt,
  routerPrompt,
  workflowChange,
} from "@/lib/route-repo";
import type { RunnerGroupBlock, RunnerGroupCheck } from "@/lib/router-setup";
import { useCopy } from "@/lib/use-copy";
import { cn, withoutOwner } from "@/lib/utils";

const TABS = { agent: "Agent prompt", file: "Workflow change" } as const;
type Tab = keyof typeof TABS;

export function UseRouter({
  repos,
  router,
  groupCheck,
  accessUrl,
  waiting,
  onCopied,
  onClose,
}: {
  /** At least one, busiest first. */
  repos: OpenRepo[];
  /** A router config's name, or undefined for the order jobs walk without naming one. */
  router?: string;
  groupCheck: RunnerGroupCheck | null;
  accessUrl: string | null;
  /** Something was copied, and the page is watching for its first run. */
  waiting: boolean;
  onCopied: () => void;
  /** Left out when nothing uses the router yet, so the panel stays. */
  onClose?: () => void;
}) {
  const [repoId, setRepoId] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>("agent");
  // Each repo's checked jobs once they've changed, by jobKey, so going back to it keeps them.
  const [picks, setPicks] = useState(new Map<number, Set<string>>());
  const repo = repos.find(({ id }) => id === repoId) ?? repos[0]!;
  const picked = picks.get(repo.id) ?? defaultPicks(repo, router);
  const workflows = pickedFrom(repo, picked);
  // A repo with no recent runs has no jobs to pick; init finds them.
  const hasJobs = repo.workflows.length > 0;
  const jobs = hasJobs
    ? workflows.flatMap((w) => w.jobs.map((job) => ({ workflow: w.workflow, job: job.name })))
    : null;
  const shownTab = hasJobs ? tab : "agent";
  const nothing = jobs?.length === 0;
  const prompt = router
    ? routerPrompt(repo.name, jobs, router)
    : routePrompt(repo.name, jobs, true);
  const change = shownTab === "file" ? workflowChange(workflows, router) : [];
  const { copied, copy } = useCopy(shownTab === "file" ? changeText(change) : prompt);
  const block = groupCheck?.blocked.find(({ repositoryId }) => repositoryId === repo.id)?.block;
  const quiet = repos.filter((each) => each.workflows.length === 0);

  const pick = (next: Set<string>) => setPicks(new Map(picks).set(repo.id, next));
  const toggle = (key: string) => {
    const next = new Set(picked);
    if (!next.delete(key)) next.add(key);
    pick(next);
  };
  const keys = repo.workflows.flatMap((w) => w.jobs.map((job) => jobKey(w.workflow, job.name)));
  const allPicked = keys.every((key) => picked.has(key));

  return (
    <section
      aria-label="Use this router"
      className="@container/use min-w-0 overflow-hidden rounded-xl border bg-card"
    >
      <div className="flex min-h-13 items-center justify-between gap-3 px-4 py-2.5">
        <h2 className="text-sm font-semibold">Use this router</h2>
        {onClose && (
          <Button variant="ghost" size="icon" className="-mr-2 size-7" onClick={onClose}>
            <XIcon aria-hidden />
            <span className="sr-only">Close</span>
          </Button>
        )}
      </div>
      <div className="grid border-t @min-[38rem]/use:grid-cols-[15rem_minmax(0,1fr)]">
        <div className="min-w-0 border-b p-4 @min-[38rem]/use:border-r @min-[38rem]/use:border-b-0">
          <Select value={String(repo.id)} onValueChange={(value) => setRepoId(Number(value))}>
            <SelectTrigger size="sm" aria-label="Repo" className="w-full text-[13px]">
              <span className="flex min-w-0 items-center gap-2 *:data-[slot=select-value]:block *:data-[slot=select-value]:truncate">
                <FolderGit2Icon aria-hidden className="size-3.5" />
                <SelectValue />
              </span>
            </SelectTrigger>
            <SelectContent>
              {repos
                .filter((each) => each.workflows.length > 0)
                .map((each) => (
                  <SelectItem key={each.id} value={String(each.id)}>
                    {withoutOwner(each.name)}
                    <PublicRepoMark repository={each.name} />
                  </SelectItem>
                ))}
              {quiet.length > 0 && (
                <SelectGroup>
                  <SelectLabel>No recent runs</SelectLabel>
                  {quiet.map((each) => (
                    <SelectItem key={each.id} value={String(each.id)}>
                      {withoutOwner(each.name)}
                      <PublicRepoMark repository={each.name} />
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
          {block && groupCheck && <GroupNote block={block} check={groupCheck} />}
          {keys.length > 1 && (
            <label className="mt-4 flex cursor-pointer items-center gap-2.5 border-b pb-3 text-[13px] font-medium">
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-[var(--color-go)]"
                checked={allPicked}
                ref={(box) => {
                  if (box) box.indeterminate = !allPicked && keys.some((key) => picked.has(key));
                }}
                onChange={() => pick(new Set(allPicked ? [] : keys))}
              />
              All jobs
            </label>
          )}
          <div className="max-h-80 overflow-y-auto">
            {repo.workflows.map((w) => (
              <fieldset key={w.workflow} className="mt-4 grid min-w-0 gap-2.5">
                <legend className="mb-2.5 max-w-full truncate text-xs text-muted-foreground">
                  {w.workflow}
                </legend>
                {w.jobs.map((job) => {
                  const key = jobKey(w.workflow, job.name);
                  return (
                    <label
                      key={key}
                      className="flex min-w-0 cursor-pointer items-center gap-2.5 text-[13px]"
                    >
                      <input
                        type="checkbox"
                        className="size-4 shrink-0 accent-[var(--color-go)]"
                        checked={picked.has(key)}
                        onChange={() => toggle(key)}
                      />
                      <span className="min-w-0 flex-1 truncate" title={job.name}>
                        {job.name}
                      </span>
                      <span className="max-w-[50%] shrink-0 truncate text-xs text-muted-foreground">
                        {job.routed ? "Routed" : job.label}
                      </span>
                    </label>
                  );
                })}
              </fieldset>
            ))}
          </div>
          {!hasJobs && (
            <p className="mt-3 text-[13px] text-muted-foreground">No runs in the last 14 days</p>
          )}
          <p className="mt-4 flex gap-3 text-xs text-muted-foreground empty:hidden">
            {accessUrl && (
              <a
                href={accessUrl}
                target="_blank"
                rel="noreferrer"
                className="hover:text-foreground"
              >
                Add a repo
              </a>
            )}
          </p>
        </div>
        <div className="flex min-w-0 flex-col gap-3 p-4">
          <div className="flex flex-wrap items-center gap-1">
            {(Object.keys(TABS) as Tab[])
              .filter((each) => each === "agent" || hasJobs)
              .map((each) => (
                <button
                  key={each}
                  type="button"
                  aria-pressed={each === shownTab}
                  onClick={() => setTab(each)}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    each === shownTab && "bg-accent font-medium text-foreground",
                  )}
                >
                  {TABS[each]}
                </button>
              ))}
            <Button
              size="sm"
              className="ml-auto max-sm:mt-1 max-sm:w-full"
              disabled={nothing}
              onClick={() => void copy().then(onCopied)}
            >
              <CopyIcon aria-hidden />
              {copied ? "Copied" : shownTab === "file" ? "Copy change" : "Copy prompt"}
            </Button>
          </div>
          <pre className="max-h-96 min-h-64 flex-1 overflow-auto rounded-md border border-border/60 bg-well py-3 font-mono text-[12px] leading-[1.6] text-ink-2">
            {nothing ? (
              <span className="block px-3.5 font-sans text-[13px] text-muted-foreground">
                Pick a job
              </span>
            ) : shownTab === "file" ? (
              <Change lines={change} />
            ) : (
              <span className="block px-3.5 break-words whitespace-pre-wrap">{prompt}</span>
            )}
          </pre>
          {waiting && (
            <p role="status" className="flex items-center gap-2 text-[13px] text-muted-foreground">
              <LoaderCircleIcon aria-hidden className="size-4 shrink-0 animate-spin" />
              Waiting for its first run
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

function Change({ lines }: { lines: ChangeLine[] }) {
  return (
    <span className="block w-max min-w-full">
      {lines.map(({ kind, text }, i) => (
        <span
          key={i}
          className={cn(
            "block px-3.5",
            kind === "+" && "bg-go/10 text-go",
            kind === "-" && "bg-destructive/10 text-destructive",
          )}
        >
          {`${kind} ${text}`}
        </span>
      ))}
    </span>
  );
}

/** Why the org's Default runner group will keep the repo's relay jobs queued, and where to fix it. */
function GroupNote({ block, check }: { block: RunnerGroupBlock; check: RunnerGroupCheck }) {
  const group = `Your org's ${check.groupName} runner group`;
  return (
    <p className="mt-3 flex items-start gap-2 text-[13px]">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-run" />
      <span>
        {block === "not_selected"
          ? `${group} doesn't include this repo, so its routed jobs would stay queued.`
          : block === "public"
            ? `${group} doesn't allow public repos, so this repo's routed jobs would stay queued.`
            : `${group} only allows private repos, so this repo's routed jobs would stay queued.`}{" "}
        <a
          href={check.settingsUrl}
          target="_blank"
          rel="noreferrer"
          className="text-go hover:text-go-hover"
        >
          Open runner group
        </a>
      </span>
    </p>
  );
}
