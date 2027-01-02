// The Router page's title: the router on show, and a menu of the others with the runners each tries.
import { AppError } from "@relayrunner/errors";
import { HOSTED_PROVIDER_IDS, type HostedProviderId } from "@relayrunner/providers";
import {
  MAX_ROUTER_NAME_LENGTH,
  type RunnerOrder,
  routerNameOf,
  RUNNER_LABELS,
} from "@relayrunner/runner-order";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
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
import { providerInfo } from "@/lib/provider-catalog";
import { renamePrompt } from "@/lib/route-repo";
import { routerWeekQuery } from "@/lib/router-week";
import {
  type NamedRouter,
  removeRepoOrder,
  removeRouterConfig,
  renameRouterConfig,
  saveRunnerOrder,
} from "@/lib/runner-order";
import { useCopy } from "@/lib/use-copy";
import { queryClient } from "@/lib/query";
import { cn, exact } from "@/lib/utils";

// How many of an order's runners fit beside its name in the menu.
const SHOWN_STEPS = 5;

/** The runners an order tries, first to last. */
function Sequence({ order }: { order?: RunnerOrder }) {
  const steps = order?.steps.filter((step) => !step.skipped) ?? [];
  // One more fits where the count of the rest would go.
  const shown = steps.length > SHOWN_STEPS + 1 ? steps.slice(0, SHOWN_STEPS) : steps;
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
  onPick,
}: {
  routers: { name: string; order?: RunnerOrder }[];
  /** The repos that still have an order of their own. */
  repos: string[];
  picked: OrderPick;
  defaultOrder: RunnerOrder;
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
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <Sequence order={order} />
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="-mx-2 flex max-w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-md px-2 py-0.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
        <span className="truncate">{picked.router ?? picked.repo ?? "Default"}</span>
        <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-88 max-w-[calc(100vw-2rem)]">
        {item("Default", {}, defaultOrder)}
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

/** Asks before a repo's jobs that name no router go back to Default. */
export function UnlinkRepo({
  workspaceId,
  repo,
  router,
  order,
  defaultOrder,
  jobs,
  onClose,
  onUnlinked,
}: {
  workspaceId: string;
  repo: string;
  router: string;
  order?: RunnerOrder;
  defaultOrder: RunnerOrder;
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
      // Before the page knows: its link can be to the repo, which is on Default now.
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
          <DialogTitle className="leading-snug break-words">Move {what} to Default?</DialogTitle>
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
              Default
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
            Move to Default
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** In the settings panel: deleting the router on show, or putting the repo on show back on Default. */
export function RouterSettings({
  workspaceId,
  picked,
  routers,
  linked,
  onRenamed,
  onRemoved,
}: {
  workspaceId: string;
  picked: OrderPick;
  routers: NamedRouter[];
  /** The repos linked to the router on show, which keep it from being deleted. */
  linked: string[];
  onRenamed: (name: string) => void;
  onRemoved: () => void;
}) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const { router: name, repo = "" } = picked;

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
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <span className="grid min-w-0 gap-1">
          <span className="font-medium">{name ? "Delete router" : "Own order"}</span>
          {linked.length > 0 && (
            <span className="break-words text-muted-foreground">
              First remove {linked.join(", ")} under Used by.
            </span>
          )}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn(name && "text-destructive hover:text-destructive")}
          disabled={linked.length > 0}
          onClick={() => setAsking(true)}
        >
          {name ? "Delete" : "Use Default"}
        </Button>
      </div>
      <Dialog open={asking} onOpenChange={(next) => !pending && setAsking(next)}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle className="leading-snug wrap-anywhere">
              {name ? `Delete ${name}?` : `Move ${repo} to Default?`}
            </DialogTitle>
          </DialogHeader>
          <p className="text-sm break-words text-muted-foreground">
            {name ? (
              <>
                Jobs with <code>router: {name}</code> will fail until their workflow names another
                router.
              </>
            ) : (
              "This deletes the repo's own order."
            )}
          </p>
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
              disabled={pending}
              onClick={() => void remove()}
            >
              {name ? "Delete router" : "Move to Default"}
            </Button>
          </DialogFooter>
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
  // The rail has read the same week.
  const { data: week, isPending } = useQuery(routerWeekQuery(workspaceId, { router: name }));
  // A linked repo's jobs that name no router keep working.
  const uses = (week?.uses ?? []).filter(({ jobs }) => jobs.some((job) => !job.unnamed));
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
            <div className="flex items-start gap-2.5 rounded-lg border border-run-edge bg-run/15 px-3.5 py-3">
              <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-run" />
              <div className="grid min-w-0 gap-1 wrap-anywhere">
                <p className="font-medium">
                  Jobs with <code>router: {name}</code> will fail
                </p>
                <p className="text-muted-foreground">
                  Change their workflows to <code>router: {to}</code>.
                </p>
              </div>
            </div>
            {uses.length > 0 && (
              <div className="grid min-w-0 gap-2">
                <div className="flex items-center justify-between gap-3">
                  <span className="font-medium">Workflows to change</span>
                  <Button type="button" size="xs" variant="outline" onClick={() => void copy()}>
                    <CopyIcon aria-hidden />
                    {copied ? "Copied" : "Copy agent prompt"}
                  </Button>
                </div>
                <ul className="max-h-64 divide-y overflow-y-auto rounded-md border">
                  {uses.map(({ repositoryId, repository, workflow, file }) => (
                    <li
                      key={`${repositoryId}:${workflow}`}
                      className="flex items-center justify-between gap-3 px-3 py-2"
                    >
                      <span className="min-w-0 truncate">{repository}</span>
                      <span className="max-w-1/2 truncate text-muted-foreground">
                        {file ?? workflow}
                      </span>
                    </li>
                  ))}
                </ul>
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

const takenError = (name: string) => `There's already a router named ${name}.`;

const nameError = (text: string, taken: NamedRouter[]) => {
  if (!text.trim()) return null;
  const name = routerNameOf(text);
  if (!name) return `Use lowercase letters, digits and hyphens, up to ${MAX_ROUTER_NAME_LENGTH}.`;
  return taken.some((each) => each.name === name) ? takenError(name) : null;
};

const PRESETS: { name: string; line: string; order: RunnerOrder }[] = [
  {
    name: "macos",
    line: "iOS and Mac builds",
    order: {
      steps: [
        { key: "machine" },
        { key: "groundbox", spendLimit: { usd: 50 } },
        { key: "instabox" },
      ],
    },
  },
  {
    name: "release",
    line: "Deploys that can't wait",
    order: {
      steps: [
        { key: "github", limit: { percent: 100 } },
        { key: "blacksmith", spendLimit: { usd: 50 } },
      ],
    },
  },
  {
    name: "agents",
    line: "Agents, up to $20",
    order: {
      steps: [
        { key: "machine" },
        { key: "github", limit: { percent: 100 } },
        { key: "ubicloud", spendLimit: { usd: 20 } },
      ],
    },
  },
  {
    name: "lite",
    line: "Checks that stay free",
    order: { steps: [{ key: "machine" }, { key: "github", limit: { percent: 100 } }] },
  },
  {
    name: "heavy",
    line: "Big builds and e2e",
    order: {
      steps: [
        { key: "blacksmith", spendLimit: { usd: 250 } },
        { key: "depot", spendLimit: { usd: 100 } },
      ],
    },
  },
];

// Whether everyone can add the preset's runners: each provider is Live (Admin › Providers).
const offered = ({ order }: { order: RunnerOrder }) =>
  order.steps.every(
    ({ key }) =>
      !HOSTED_PROVIDER_IDS.some((id) => id === key) ||
      providerInfo(key as HostedProviderId).status === "live",
  );

/** Names a router and picks the runners it starts with. An empty one is saved with its first runner. */
export function NewRouter({
  workspaceId,
  defaultOrder,
  taken,
  onClose,
  onMade,
}: {
  workspaceId: string;
  defaultOrder: RunnerOrder;
  taken: NamedRouter[];
  onClose: () => void;
  /** `empty` when nothing is saved yet, as an order needs a runner. */
  onMade: (name: string, empty: boolean) => void;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [start, setStart] = useState("copy");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const name = routerNameOf(text);
  const error = nameError(text, taken) ?? failed;
  const presets = PRESETS.filter((preset) => !nameError(preset.name, taken) && offered(preset));
  const order = PRESETS.find((preset) => preset.name === start)?.order ?? defaultOrder;

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!name || nameError(text, taken)) return;
    if (start === "empty") return onMade(name, true);
    setPending(true);
    setFailed(null);
    try {
      await saveRunnerOrder(workspaceId, { ...order, version: "new" }, { router: name });
      // `sync` waits for the page to know the new router.
      await router.invalidate({ sync: true });
      onMade(name, false);
    } catch (caught) {
      setFailed(
        !(caught instanceof AppError)
          ? "Couldn't create it. Try again."
          : caught.code === "RUNNER_ORDER_CHANGED"
            ? takenError(name)
            : caught.message,
      );
      setPending(false);
    }
  }

  const choose = (next: string) => {
    // A preset names the router too, until someone types a name of their own.
    if (!text || PRESETS.some((preset) => preset.name === text))
      setText(PRESETS.some((preset) => preset.name === next) ? next : "");
    setStart(next);
  };
  const card = (on: boolean) =>
    cn(
      "flex min-w-0 flex-col gap-3 rounded-lg border px-3.5 py-3 text-left text-[13px] outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring",
      on && "border-go bg-go/10 hover:bg-go/10",
    );
  const check = <CheckIcon aria-hidden className="size-4 shrink-0 text-go" />;
  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[min(48rem,calc(100%-2rem))]"
      >
        <form className="grid min-w-0 gap-5" onSubmit={(event) => void create(event)}>
          <DialogHeader>
            <DialogTitle>New router</DialogTitle>
          </DialogHeader>
          <label className="grid gap-2 text-sm font-medium">
            Name
            <Input
              autoFocus
              className="font-mono"
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setFailed(null);
              }}
            />
            {error && (
              <span role="alert" className="font-normal text-destructive">
                {error}
              </span>
            )}
          </label>
          <fieldset className="grid min-w-0 gap-2">
            <legend className="mb-2 text-sm font-medium">Start with</legend>
            <div className="grid gap-2.5 sm:grid-cols-2 md:grid-cols-3">
              <div className="grid min-w-0 gap-2.5">
                <button
                  type="button"
                  aria-pressed={start === "empty"}
                  className={cn(card(start === "empty"), "justify-center")}
                  onClick={() => choose("empty")}
                >
                  <span className="flex justify-between font-medium">
                    Empty {start === "empty" && check}
                  </span>
                </button>
                <button
                  type="button"
                  aria-pressed={start === "copy"}
                  className={cn(card(start === "copy"), "justify-center")}
                  onClick={() => choose("copy")}
                >
                  <span className="flex justify-between font-medium">
                    Copy of Default {start === "copy" && check}
                  </span>
                  <Sequence order={defaultOrder} />
                </button>
              </div>
              {presets.map((preset) => (
                <button
                  key={preset.name}
                  type="button"
                  aria-pressed={start === preset.name}
                  className={card(start === preset.name)}
                  onClick={() => choose(preset.name)}
                >
                  <span className="grid w-full gap-0.5">
                    <span className="flex justify-between font-mono font-medium">
                      {preset.name} {start === preset.name && check}
                    </span>
                    <span className="text-muted-foreground">{preset.line}</span>
                  </span>
                  <ol className="grid gap-1.5">
                    {preset.order.steps.map((step, i) => (
                      <li key={i} className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span className="w-2 tabular-nums">{i + 1}</span>
                        <ProviderMark provider={step.key} className="size-4 rounded-[4px]" />
                        {RUNNER_LABELS[step.key]}
                      </li>
                    ))}
                  </ol>
                </button>
              ))}
            </div>
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name || !!nameError(text, taken) || pending}>
              Create router
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
