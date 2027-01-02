// The Router page's menu: the router on show, and the others with the runners each tries.
import type { RouterWeek } from "@relayrunner/api-types";
import { AppError } from "@relayrunner/errors";
import { type RunnerOrder, routerNameOf } from "@relayrunner/runner-order";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { ProviderMark } from "@/components/providers";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { nameError } from "@/lib/router-name";
import { renamePrompt } from "@/lib/route-repo";
import { routerWeekQuery } from "@/lib/router-week";
import {
  makeDefaultRouter,
  type NamedRouter,
  removeRepoOrder,
  removeRouterConfig,
  renameRouterConfig,
} from "@/lib/runner-order";
import { useCopy } from "@/lib/use-copy";
import { queryClient } from "@/lib/query";
import { cn, exact, withoutOwner } from "@/lib/utils";

// How many of an order's runners fit beside a name in a dialog, and in the menu, where the default
// router's mark has to fit too.
const SHOWN_STEPS = 5;
const MENU_STEPS = 3;

/** The runners an order tries, first to last. */
function Sequence({ order, max = SHOWN_STEPS }: { order?: RunnerOrder; max?: number }) {
  const steps = order?.steps.filter((step) => !step.skipped) ?? [];
  // One more fits where the count of the rest would go.
  const shown = steps.length > max + 1 ? steps.slice(0, max) : steps;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {shown.map((step, i) => (
        <span key={i} className="flex items-center gap-1">
          {i > 0 && <ChevronRightIcon aria-hidden className="size-3 text-muted-foreground" />}
          {/* A menu item greys its icons; these are the runners' own marks. */}
          <span className="flex text-foreground [&_svg]:text-inherit!">
            <ProviderMark provider={step.key} className="size-4 rounded-[4px]" />
          </span>
        </span>
      ))}
      {steps.length > shown.length && (
        <span className="text-xs text-muted-foreground tabular-nums">
          +{steps.length - shown.length}
        </span>
      )}
    </span>
  );
}

/** Which order the page shows: a router's, a repo's own, or with neither the default one. */
export type OrderPick = { repo?: string; router?: string };

export function RouterMenu({
  routers,
  repos,
  picked,
  defaultOrder,
  defaultRouter,
  onPick,
}: {
  routers: { name: string; order?: RunnerOrder }[];
  /** The repos that still have an order of their own. */
  repos: string[];
  picked: OrderPick;
  defaultOrder: RunnerOrder;
  /** The default router's name, once it has one. */
  defaultRouter?: string;
  onPick: (pick: OrderPick) => void;
}) {
  const item = (label: string, pick: OrderPick, order?: RunnerOrder) => (
    <DropdownMenuItem key={label} className="gap-3 py-2" onSelect={() => onPick(pick)}>
      <CheckIcon
        aria-hidden
        className={
          pick.router === picked.router && pick.repo === picked.repo ? "text-go" : "invisible"
        }
      />
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate">{label}</span>
        {pick.router && pick.router === defaultRouter && <DefaultBadge />}
      </span>
      <Sequence order={order} max={MENU_STEPS} />
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="min-w-0 shrink">
          <span className="truncate">{picked.router ?? picked.repo ?? "Default"}</span>
          {picked.router && picked.router === defaultRouter && (
            <DefaultBadge className="max-sm:hidden" />
          )}
          <ChevronDownIcon aria-hidden className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-88 max-w-[calc(100vw-2rem)]">
        {!defaultRouter && item("Default", {}, defaultOrder)}
        {routers.map(({ name, order }) => item(name, { router: name }, order))}
        {repos.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Repos with their own order</DropdownMenuLabel>
            {repos.map((repo) => item(repo, { repo }))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const DefaultBadge = ({ className }: { className?: string }) => (
  <span
    className={cn(
      "shrink-0 rounded-md bg-accent px-1.5 text-xs font-normal text-muted-foreground",
      className,
    )}
  >
    Default
  </span>
);

/** Asks before a repo's jobs that name no router go back to the default one. */
export function UnlinkRepo({
  workspaceId,
  repo,
  router,
  order,
  defaultOrder,
  defaultRouter = "Default",
  jobs,
  onClose,
  onUnlinked,
}: {
  workspaceId: string;
  repo: string;
  router: string;
  order?: RunnerOrder;
  defaultOrder: RunnerOrder;
  defaultRouter?: string;
  /** The repo's jobs from the past week that name no router. */
  jobs: { key: string; name: string; workflow: string; runs: number }[];
  onClose: () => void;
  onUnlinked: () => void;
}) {
  const page = useRouter();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const what = jobs.length === 0 ? repo : jobs.length === 1 ? jobs[0]!.name : `${jobs.length} jobs`;

  async function unlink() {
    setPending(true);
    setFailed(false);
    try {
      await removeRepoOrder(workspaceId, repo);
      // Before the page knows: its link can be to the repo, which is on the default now.
      onUnlinked();
      for (const report of ["router-week", "job-estimates"])
        void queryClient.invalidateQueries({ queryKey: [report, workspaceId] });
      await page.invalidate({ sync: true });
      onClose();
    } catch {
      setFailed(true);
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle className="leading-snug wrap-anywhere">
            Move {what} to {defaultRouter}?
          </DialogTitle>
        </DialogHeader>
        <div className="grid min-w-0 gap-4 text-sm">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
            <dt className="text-muted-foreground">Now</dt>
            <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 break-words">{router}</span>
              <Sequence order={order} />
            </dd>
            <dt className="text-muted-foreground">After</dt>
            <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 wrap-anywhere">{defaultRouter}</span>
              <Sequence order={defaultOrder} />
            </dd>
          </dl>
          {jobs.length > 0 && (
            <div className="grid min-w-0 gap-2">
              <span className="break-words">{repo} jobs that don't name a router</span>
              <ul className="max-h-64 divide-y overflow-y-auto rounded-md border">
                {jobs.map(({ key, name, workflow, runs }) => (
                  <li key={key} className="flex items-center justify-between gap-3 px-3 py-2">
                    <span className="min-w-0 truncate">
                      {name} <span className="text-muted-foreground">{workflow}</span>
                    </span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {exact(runs)} in 7d
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {failed && (
            <p role="alert" className="text-destructive">
              Couldn't move {jobs.length > 1 ? "them" : "it"}. Try again.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={pending} onClick={() => void unlink()}>
            Move
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The workflows whose jobs name the router, which fail without it. */
function useNamedIn(workspaceId: string, name = "") {
  // The rail has read the same week.
  const { data, isPending } = useQuery({
    ...routerWeekQuery(workspaceId, { router: name }),
    enabled: !!name,
  });
  // A linked repo's jobs that name no router keep working.
  const uses = (data?.uses ?? []).filter(({ jobs }) => jobs.some((job) => !job.unnamed));
  return { uses, isPending: !!name && isPending };
}

/** Says which jobs fail once the router's name is gone. */
function FailWarning({
  name,
  className,
  iconClassName,
  children,
}: {
  name: string;
  className: string;
  iconClassName: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex items-start gap-2.5 rounded-lg border px-3.5 py-3", className)}>
      <TriangleAlertIcon aria-hidden className={cn("mt-0.5 size-4 shrink-0", iconClassName)} />
      <div className="grid min-w-0 gap-1 wrap-anywhere">
        <p className="font-medium">
          Jobs with <code>router: {name}</code> will fail
        </p>
        <p className="text-muted-foreground">{children}</p>
      </div>
    </div>
  );
}

function Workflows({ uses }: { uses: RouterWeek["uses"] }) {
  return (
    <ul className="max-h-64 divide-y overflow-y-auto rounded-md border">
      {uses.map(({ repositoryId, repository, workflow, file }) => (
        <li
          key={`${repositoryId}:${workflow}`}
          className="flex items-center justify-between gap-3 px-3 py-2"
        >
          <span className="min-w-0 truncate">{repository}</span>
          <span className="max-w-1/2 truncate text-muted-foreground">{file ?? workflow}</span>
        </li>
      ))}
    </ul>
  );
}

/** In the settings panel: the router on show's name, whether it's the default, and deleting it, or putting the repo on show on the default router. */
export function RouterSettings({
  workspaceId,
  picked,
  routers,
  linked,
  defaultOrder,
  defaultRouter,
  firstRouter,
  apart,
  onRenamed,
  onRemoved,
}: {
  workspaceId: string;
  picked: OrderPick;
  routers: NamedRouter[];
  /** The repos linked to the router on show, which keep it from being deleted. */
  linked: string[];
  defaultOrder: RunnerOrder;
  defaultRouter?: string;
  /** The workspace's first router, which can't be deleted. */
  firstRouter?: string;
  /** The repos whose jobs don't use the default router when their workflow names none. */
  apart: string[];
  onRenamed: (name: string) => void;
  onRemoved: () => void;
}) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const { router: name, repo = "" } = picked;
  const isDefault = !!name && name === defaultRouter;
  const { uses, isPending } = useNamedIn(workspaceId, name);

  async function remove() {
    setPending(true);
    setFailed(false);
    try {
      await (name ? removeRouterConfig(workspaceId, name) : removeRepoOrder(workspaceId, repo));
      onRemoved();
      await router.invalidate();
    } catch {
      setFailed(true);
      setPending(false);
    }
  }

  return (
    <div className="divide-y rounded-xl border text-sm">
      {name && (
        <RenameRouter
          workspaceId={workspaceId}
          name={name}
          routers={routers}
          onRenamed={onRenamed}
        />
      )}
      {isDefault && (
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <span className="font-medium">Default router</span>
          <span className="flex h-8 items-center gap-1.5 text-go">
            <CheckIcon aria-hidden className="size-4" />
            Default
          </span>
        </div>
      )}
      {name && defaultRouter && !isDefault && (
        <MakeDefault
          workspaceId={workspaceId}
          name={name}
          routers={routers}
          defaultOrder={defaultOrder}
          defaultRouter={defaultRouter}
          apart={apart}
        />
      )}
      {(!name || name !== firstRouter) && (
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <span className="grid min-w-0 gap-1">
            <span className="font-medium">{name ? "Delete router" : "Own order"}</span>
            {!isDefault && linked.length > 0 && (
              <span className="break-words text-muted-foreground">Used by {linked.join(", ")}</span>
            )}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={cn(name && "text-destructive hover:text-destructive")}
            disabled={isDefault || linked.length > 0}
            onClick={() => setAsking(true)}
          >
            {name ? "Delete" : "Use default"}
          </Button>
        </div>
      )}
      <Dialog open={asking} onOpenChange={(next) => !pending && setAsking(next)}>
        <DialogContent
          aria-describedby={undefined}
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        >
          <DialogHeader>
            <DialogTitle className="leading-snug wrap-anywhere">
              {name ? `Delete ${name}?` : `Move ${repo} to ${defaultRouter ?? "Default"}?`}
            </DialogTitle>
          </DialogHeader>
          {name ? (
            <div className="grid min-w-0 gap-4 text-sm">
              <FailWarning
                name={name}
                className="border-destructive/40 bg-destructive/10"
                iconClassName="text-destructive"
              >
                Change their workflows to another router first.
              </FailWarning>
              {uses.length > 0 && (
                <div className="grid min-w-0 gap-2">
                  <span className="font-medium">Workflows that will fail</span>
                  <Workflows uses={uses} />
                </div>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">This deletes the repo's own order.</p>
          )}
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              {name ? "Couldn't delete it. Try again." : "Couldn't move it. Try again."}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => setAsking(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={name ? "destructive" : "default"}
              disabled={pending || isPending}
              onClick={() => void remove()}
            >
              {name ? "Delete router" : "Move"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Makes the router on show the default, after showing the jobs that move. */
function MakeDefault({
  workspaceId,
  name,
  routers,
  defaultOrder,
  defaultRouter,
  apart,
}: {
  workspaceId: string;
  name: string;
  routers: NamedRouter[];
  defaultOrder: RunnerOrder;
  defaultRouter: string;
  /** The repos on a router of their own, whose jobs stay there. */
  apart: string[];
}) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // The default's jobs, and the ones that ran here while this one was the default before.
  const { data: week } = useQuery(routerWeekQuery(workspaceId, {}));
  const { data: own } = useQuery(routerWeekQuery(workspaceId, { router: name }));
  const moving = new Map<string, { name: string; where: string; runs: number }>();
  for (const { repository, workflow, file, jobs } of [...(week?.uses ?? []), ...(own?.uses ?? [])])
    for (const job of jobs) {
      if (!job.unnamed || apart.includes(repository)) continue;
      const key = `${repository}:${workflow}:${job.name}`;
      const runs = (moving.get(key)?.runs ?? 0) + job.runs;
      moving.set(key, {
        name: job.name,
        where: `${withoutOwner(repository)} / ${file ?? workflow}`,
        runs,
      });
    }
  const jobs = [...moving].map(([key, job]) => ({ key, ...job }));

  async function save() {
    setPending(true);
    setFailed(false);
    try {
      await makeDefaultRouter(workspaceId, name);
      for (const report of ["router-week", "job-estimates"])
        // Not the old default's numbers under the new one's name.
        void queryClient.resetQueries({ queryKey: [report, workspaceId] });
      await router.invalidate({ sync: true });
      setAsking(false);
    } catch {
      setFailed(true);
    }
    setPending(false);
  }

  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="font-medium">Default router</span>
      <Button type="button" size="sm" variant="outline" onClick={() => setAsking(true)}>
        Make default
      </Button>
      <Dialog open={asking} onOpenChange={(next) => !pending && setAsking(next)}>
        <DialogContent
          aria-describedby={undefined}
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        >
          <form
            className="grid min-w-0 gap-4 text-sm"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <DialogHeader>
              <DialogTitle className="leading-snug wrap-anywhere">
                Make {name} the default?
              </DialogTitle>
            </DialogHeader>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
              <dt className="text-muted-foreground">Now</dt>
              <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 wrap-anywhere">{defaultRouter}</span>
                <Sequence order={defaultOrder} />
              </dd>
              <dt className="text-muted-foreground">After</dt>
              <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 wrap-anywhere">{name}</span>
                <Sequence order={routers.find((each) => each.name === name)?.order} />
              </dd>
            </dl>
            {jobs.length > 0 && (
              <div className="grid min-w-0 gap-2">
                <span className="font-medium">
                  {jobs.length} {jobs.length === 1 ? "job moves" : "jobs move"}
                </span>
                <ul className="max-h-56 divide-y overflow-y-auto rounded-md border">
                  {jobs.map((job) => (
                    <li key={job.key} className="flex items-center justify-between gap-3 px-3 py-2">
                      <span className="min-w-0 truncate">
                        {job.name} <span className="text-muted-foreground">{job.where}</span>
                      </span>
                      <span className="shrink-0 text-muted-foreground tabular-nums">
                        {exact(job.runs)} in 7d
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {failed && (
              <p role="alert" className="text-destructive">
                Couldn't change it. Try again.
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => setAsking(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pending || !week || !own}>
                Make default
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The name of the router on show. */
function RenameRouter({
  workspaceId,
  name,
  routers,
  onRenamed,
}: {
  workspaceId: string;
  name: string;
  routers: NamedRouter[];
  onRenamed: (name: string) => void;
}) {
  const router = useRouter();
  const [text, setText] = useState(name);
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const to = routerNameOf(text);
  const error = nameError(
    text,
    routers.filter((each) => each.name !== name),
  );
  const ready = !!to && to !== name && !error;
  const { uses, isPending } = useNamedIn(workspaceId, name);
  const { copied, copy } = useCopy(() => renamePrompt(uses, name, to ?? ""));

  async function rename() {
    if (!ready) return;
    setPending(true);
    setFailed(null);
    try {
      await renameRouterConfig(workspaceId, name, to);
      // `sync` waits for the page to know the new name.
      await router.invalidate({ sync: true });
      onRenamed(to);
    } catch (caught) {
      setFailed(caught instanceof AppError ? caught.message : "Couldn't rename it. Try again.");
      setPending(false);
    }
  }

  return (
    <form
      className="grid gap-2 px-4 py-4"
      onSubmit={(event) => {
        event.preventDefault();
        setFailed(null);
        setAsking(ready);
      }}
    >
      <label htmlFor="router-rename" className="font-medium">
        Name
      </label>
      <div className="flex gap-2">
        <Input
          id="router-rename"
          className="min-w-0 flex-1 font-mono"
          autoComplete="off"
          spellCheck={false}
          value={text}
          aria-invalid={!!error}
          aria-describedby={error ? "router-rename-error" : undefined}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" variant="outline" disabled={!ready}>
          Rename
        </Button>
      </div>
      {error && (
        <p id="router-rename-error" role="alert" className="break-words text-destructive">
          {error}
        </p>
      )}
      <Dialog open={asking} onOpenChange={(next) => !pending && setAsking(next)}>
        <DialogContent
          aria-describedby={undefined}
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        >
          <DialogHeader>
            <DialogTitle className="leading-snug wrap-anywhere">
              Rename {name} to {to}?
            </DialogTitle>
          </DialogHeader>
          <div className="grid min-w-0 gap-4 text-sm">
            <FailWarning name={name} className="border-run-edge bg-run/15" iconClassName="text-run">
              Change their workflows to <code>router: {to}</code>.
            </FailWarning>
            {uses.length > 0 && (
              <div className="grid min-w-0 gap-2">
                <div className="flex items-center justify-between gap-3">
                  <span className="font-medium">Workflows to change</span>
                  <Button type="button" size="xs" variant="outline" onClick={() => void copy()}>
                    <CopyIcon aria-hidden />
                    {copied ? "Copied" : "Copy agent prompt"}
                  </Button>
                </div>
                <Workflows uses={uses} />
              </div>
            )}
            {failed && (
              <p role="alert" className="break-words text-destructive">
                {failed}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => setAsking(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              className="bg-run text-run-ink hover:bg-run/90"
              disabled={pending || isPending}
              onClick={() => void rename()}
            >
              Rename router
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  );
}
