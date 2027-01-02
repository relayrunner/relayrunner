// The Router page's title: the router on show, and a menu of the others with the runners each tries.
import {
  MAX_ROUTER_NAME_LENGTH,
  type RunnerOrder,
  routerNameOf,
  RUNNER_LABELS,
} from "@relayrunner/runner-order";
import { useQueries } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";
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
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  getRouterConfigOrder,
  getRunnerOrder,
  removeRouterConfig,
  saveRunnerOrder,
} from "@/lib/runner-order";
import { cn } from "@/lib/utils";

/** The runners an order tries, first to last. */
export function Sequence({ order }: { order?: RunnerOrder }) {
  return (
    <span className="flex items-center gap-1">
      {order?.steps.map((step, i) => (
        <span key={i} className="flex items-center gap-1">
          {i > 0 && <ChevronRightIcon aria-hidden className="size-3 text-muted-foreground" />}
          {/* A menu item greys its icons; these are the runners' own marks. */}
          <span className="flex text-foreground [&_svg]:text-inherit!">
            <ProviderMark provider={step.key} className="size-4 rounded-[4px]" />
          </span>
        </span>
      ))}
    </span>
  );
}

export function RouterMenu({
  workspaceId,
  names,
  picked,
  defaultOrder,
  onPick,
}: {
  workspaceId: string;
  names: string[];
  picked?: string;
  defaultOrder: RunnerOrder;
  onPick: (name?: string) => void;
}) {
  const orders = useQueries({
    queries: names.map((name) => ({
      queryKey: ["router-sequence", workspaceId, name],
      queryFn: () => getRouterConfigOrder(workspaceId, name),
    })),
  });
  const rows = [
    { name: undefined, order: defaultOrder },
    ...names.map((name, i) => ({ name, order: orders[i]?.data?.order })),
  ];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="-mx-2 flex max-w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-md px-2 py-0.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
        <span className="truncate">{picked ?? "Default"}</span>
        <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-88 max-w-[calc(100vw-2rem)]">
        {rows.map(({ name, order }) => (
          <DropdownMenuItem key={name ?? ""} className="gap-3 py-2" onSelect={() => onPick(name)}>
            <CheckIcon aria-hidden className={name === picked ? "text-go" : "invisible"} />
            <span className="min-w-0 flex-1 truncate">{name ?? "Default"}</span>
            <Sequence order={order} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Asks before a repo's jobs that name no router move to the default one. */
export function RemoveFallback({
  workspaceId,
  repo,
  router,
  jobs,
  onClose,
}: {
  workspaceId: string;
  repo: string;
  router: string;
  jobs: { name: string; runs: number }[];
  onClose: () => void;
}) {
  const [from, to] = useQueries({
    queries: [
      {
        queryKey: ["router-sequence", workspaceId, router],
        queryFn: () => getRouterConfigOrder(workspaceId, router),
      },
      {
        queryKey: ["router-sequence", workspaceId, ""],
        queryFn: () => getRunnerOrder(workspaceId),
      },
    ],
  });
  const count = jobs.length === 1 ? jobs[0]!.name : `${jobs.length} jobs`;
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle className="leading-snug">Move {count} to Default?</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4 text-sm">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
            <dt className="text-muted-foreground">Now</dt>
            <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {router}
              <Sequence order={from.data?.order} />
            </dd>
            <dt className="text-muted-foreground">After</dt>
            <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
              Default
              <Sequence order={to.data?.order} />
            </dd>
          </dl>
          <div className="grid gap-2">
            <span className="break-words">{repo} jobs that don't name a router</span>
            <ul className="rounded-md border">
              {jobs.map((job) => (
                <li
                  key={job.name}
                  className="flex items-center justify-between gap-3 px-3 py-2 not-first:border-t"
                >
                  <span className="min-w-0 truncate">{job.name}</span>
                  <span className="shrink-0 text-muted-foreground tabular-nums">
                    {job.runs} runs in 7d
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={onClose}>
            Move {count}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const nameError = (text: string, taken: string[]) => {
  if (!text.trim()) return null;
  const name = routerNameOf(text);
  if (!name) return `Use lowercase letters, digits and hyphens, up to ${MAX_ROUTER_NAME_LENGTH}.`;
  return taken.includes(name) ? `There's already a router named ${name}.` : null;
};

/** In the settings panel: the router on show's name, and deleting it. */
export function RouterSettings({
  workspaceId,
  name,
  taken,
  onDeleted,
}: {
  workspaceId: string;
  name: string;
  taken: string[];
  onDeleted: () => void;
}) {
  const router = useRouter();
  const [text, setText] = useState(name);
  const [deleting, setDeleting] = useState(false);
  const error = nameError(
    text,
    taken.filter((each) => each !== name),
  );
  return (
    <section aria-label={name} className="grid gap-4 rounded-xl border px-4 py-4 text-sm">
      <form className="grid gap-2" onSubmit={(event) => event.preventDefault()}>
        <label htmlFor="router-name" className="font-medium">
          Name
        </label>
        <div className="flex gap-2">
          <Input
            id="router-name"
            className="min-w-0 flex-1 font-mono"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <Button
            type="submit"
            variant="outline"
            disabled={!text.trim() || text === name || !!error}
          >
            Rename
          </Button>
        </div>
        <p className={cn("text-muted-foreground", error && "text-destructive")}>
          {error ?? (
            <>
              After a rename, <code className="break-words">router: {name}</code> keeps working.
            </>
          )}
        </p>
      </form>
      <div className="flex items-center justify-between gap-3 border-t pt-4">
        <span className="font-medium">Delete router</span>
        <Button
          type="button"
          variant="outline"
          className="text-destructive hover:text-destructive"
          onClick={() => setDeleting(true)}
        >
          Delete
        </Button>
      </div>
      <Dialog open={deleting} onOpenChange={setDeleting}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle className="leading-snug break-words">Delete {name}?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Jobs with <code className="break-words">router: {name}</code> will fail until their
            workflow names another router.
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDeleting(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() =>
                void removeRouterConfig(workspaceId, name)
                  .then(() => router.invalidate())
                  .then(onDeleted)
              }
            >
              Delete router
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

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

/** Names a router and picks the runners it starts with. */
export function NewRouter({
  workspaceId,
  defaultOrder,
  taken,
  onClose,
  onMade,
}: {
  workspaceId: string;
  defaultOrder: RunnerOrder;
  taken: string[];
  onClose: () => void;
  onMade: (name: string) => void;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [start, setStart] = useState("copy");
  const name = routerNameOf(text);
  const error = nameError(text, taken);
  const presets = PRESETS.filter((preset) => !taken.includes(preset.name));
  const order =
    start === "empty"
      ? { steps: [] }
      : (PRESETS.find((preset) => preset.name === start)?.order ?? defaultOrder);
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
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[min(48rem,calc(100%-2rem))]"
      >
        <form
          className="grid min-w-0 gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name || error) return;
            void saveRunnerOrder(workspaceId, { ...order, version: "new" }, { router: name })
              .then(() => router.invalidate())
              .then(() => onMade(name));
          }}
        >
          <DialogHeader>
            <DialogTitle>New router</DialogTitle>
          </DialogHeader>
          <label className="grid gap-2 text-sm font-medium">
            Name
            <Input
              className="font-mono"
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            {error && <span className="font-normal text-destructive">{error}</span>}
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
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name || !!error}>
              Create router
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
