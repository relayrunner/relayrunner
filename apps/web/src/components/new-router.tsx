// The Router page's New router view: start empty, from a copy of the default or from a preset, then name it.
import { AppError } from "@relayrunner/errors";
import {
  FREE_MINUTES,
  isFreeMinutesProvider,
  minutesLimitOf,
  type RunnerOrder,
  type RunnerStep,
  routerNameOf,
  machineStepLabel,
} from "@relayrunner/runner-order";
import { Link, useRouter } from "@tanstack/react-router";
import { ArrowLeftIcon, ChevronRightIcon, CopyIcon, PlusIcon } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { nameError, takenError } from "@/lib/router-name";
import { isOffered, PRESET_GROUPS, ROUTER_PRESETS, type RouterPreset } from "@/lib/router-presets";
import { type NamedRouter, saveRunnerOrder } from "@/lib/runner-order";
import { cn } from "@/lib/utils";

const CARD =
  "rounded-xl border text-left outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** What a new router starts from. An empty one has no order. */
type Start = { title: string; order?: RunnerOrder; preset?: RouterPreset };

function Marks({ steps, className }: { steps: RunnerStep[]; className: string }) {
  return (
    <span className="flex flex-wrap items-center gap-1">
      {steps.map((step, i) => (
        <ProviderMark key={i} provider={step.key} className={className} />
      ))}
    </span>
  );
}

// The runners a preset adds to what every workspace already has.
const featured = ({ steps }: RouterPreset) => {
  const clouds = steps.filter(({ key }) => key !== "machine" && key !== "github");
  return clouds.length > 0 ? clouds : steps;
};

export function NewRouter({
  workspaceId,
  defaultOrder,
  defaultRouter = "Default",
  taken,
  onMade,
}: {
  workspaceId: string;
  defaultOrder: RunnerOrder;
  defaultRouter?: string;
  taken: NamedRouter[];
  /** `empty` when nothing is saved yet, as an order needs a runner. */
  onMade: (name: string, empty: boolean) => void;
}) {
  const [start, setStart] = useState<Start | null>(null);
  const presets = ROUTER_PRESETS.filter(
    (preset) => !nameError(preset.name, taken) && isOffered(preset),
  );
  return (
    <section className="grid gap-8">
      <header className="grid justify-items-start gap-3">
        <Link
          to="/router"
          search={(prev) => ({ ...prev, new: undefined })}
          className="flex items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground"
        >
          <ArrowLeftIcon aria-hidden className="size-4" />
          Router
        </Link>
        <h1 className="text-[21px] leading-tight font-bold tracking-[-0.01em]">New router</h1>
      </header>
      <div className="grid gap-2.5 sm:grid-cols-2 sm:gap-3">
        <PlainCard
          icon={<PlusIcon aria-hidden className="size-5" />}
          title="Empty"
          onClick={() => setStart({ title: "Empty" })}
        >
          <span className="text-[13px] text-muted-foreground">Pick your own runners</span>
        </PlainCard>
        <PlainCard
          icon={<CopyIcon aria-hidden className="size-5" />}
          title={`Copy of ${defaultRouter}`}
          onClick={() => setStart({ title: `Copy of ${defaultRouter}`, order: defaultOrder })}
        >
          <Marks
            steps={defaultOrder.steps.filter((step) => !step.skipped)}
            className="size-5 rounded-[5px]"
          />
        </PlainCard>
      </div>
      {PRESET_GROUPS.map((group) => {
        const inGroup = presets.filter((preset) => preset.group === group);
        return (
          inGroup.length > 0 && (
            <section key={group} className="grid gap-3">
              <h2 className="text-sm font-medium">{group}</h2>
              <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
                {inGroup.map((preset) => (
                  <PresetCard
                    key={preset.name}
                    preset={preset}
                    onClick={() =>
                      setStart({ title: preset.name, order: { steps: preset.steps }, preset })
                    }
                  />
                ))}
              </div>
            </section>
          )
        );
      })}
      {start && (
        <NameRouter
          workspaceId={workspaceId}
          start={start}
          taken={taken}
          onClose={() => setStart(null)}
          onMade={onMade}
        />
      )}
    </section>
  );
}

function PlainCard({
  icon,
  title,
  onClick,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className={cn(
        CARD,
        "flex min-w-0 items-center gap-4 bg-card p-4 shadow-xs hover:border-go hover:bg-go/5 sm:p-5",
      )}
      onClick={onClick}
    >
      <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-go/10 text-go">
        {icon}
      </span>
      <span className="grid min-w-0 flex-1 gap-1">
        <span className="text-[15px] font-semibold">{title}</span>
        {children}
      </span>
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

function PresetCard({ preset, onClick }: { preset: RouterPreset; onClick: () => void }) {
  return (
    <button
      type="button"
      className={cn(
        CARD,
        "flex min-w-0 flex-col gap-4 p-3.5 text-[13px] hover:bg-accent/40 sm:p-4",
      )}
      onClick={onClick}
    >
      <Marks steps={featured(preset)} className="size-6 rounded-md" />
      <span className="grid flex-1 content-start gap-0.5">
        <span className="font-mono font-medium">{preset.name}</span>
        <span className="text-muted-foreground">{preset.line}</span>
      </span>
      {preset.best && <span className="text-xs text-go">{preset.best}</span>}
    </button>
  );
}

/** Where a step stops for the month, if it does. */
function limitText(step: RunnerStep) {
  const minutes = minutesLimitOf(step);
  if (minutes) {
    if (minutes.minutes) return `${minutes.minutes.toLocaleString("en-US")} min`;
    if (minutes.percent < 100) return `${minutes.percent}%`;
    return isFreeMinutesProvider(step.key)
      ? `${FREE_MINUTES[step.key].toLocaleString("en-US")} min`
      : "Included";
  }
  return "spendLimit" in step && step.spendLimit
    ? `$${step.spendLimit.usd.toLocaleString("en-US")}`
    : null;
}

function Runners({ steps, preset }: { steps: RunnerStep[]; preset?: RouterPreset }) {
  const notes = preset?.notes;
  return (
    <div className="grid gap-2">
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>Runner</span>
        {steps.some(limitText) && <span>Monthly limit</span>}
      </div>
      <ol className="grid gap-2.5">
        {steps.map((step, i) => (
          <li key={i} className="flex items-center gap-2.5 text-[13px]">
            <span className="w-3 text-xs text-muted-foreground tabular-nums">{i + 1}</span>
            <ProviderMark provider={step.key} className="size-5 rounded-[5px]" />
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
              {machineStepLabel(step)}
              {notes?.[step.key] && <span className="text-xs text-go">{notes[step.key]}</span>}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {limitText(step)}
            </span>
          </li>
        ))}
      </ol>
      {notes && (
        <p className="pt-1 text-xs text-muted-foreground">
          Compared with GitHub{!preset.mac && " at 4 vCPU"}, from{" "}
          <a
            href="https://runnersbench.com"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4 hover:text-foreground"
          >
            RunnersBench
          </a>
          , Jan 2027
        </p>
      )}
    </div>
  );
}

/** Shows the runners a router starts with and asks for its name. */
function NameRouter({
  workspaceId,
  start,
  taken,
  onClose,
  onMade,
}: {
  workspaceId: string;
  start: Start;
  taken: NamedRouter[];
  onClose: () => void;
  onMade: (name: string, empty: boolean) => void;
}) {
  const page = useRouter();
  const [text, setText] = useState(start.preset ? start.title : "");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const name = routerNameOf(text);
  // The page can know the new router before this closes.
  const invalid = pending ? null : nameError(text, taken);
  const error = invalid ?? failed;

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!name || invalid || pending) return;
    if (!start.order) return onMade(name, true);
    setPending(true);
    setFailed(null);
    try {
      await saveRunnerOrder(workspaceId, { ...start.order, version: "new" }, { router: name });
      // `sync` waits for the page to know the new router.
      await page.invalidate({ sync: true });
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

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          // A preset has a name already, so a phone's keyboard shouldn't cover its runners.
          if (!start.preset) return;
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
      >
        <form className="grid min-w-0 gap-5" onSubmit={(event) => void create(event)}>
          <DialogHeader className="text-left">
            <DialogTitle className={cn(start.preset && "font-mono")}>{start.title}</DialogTitle>
            {start.preset && <p className="text-sm text-muted-foreground">{start.preset.line}</p>}
          </DialogHeader>
          {start.order && <Runners steps={start.order.steps} preset={start.preset} />}
          <label className="grid gap-2 text-sm font-medium">
            Name
            <Input
              autoFocus={!start.preset}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              value={text}
              aria-invalid={!!error}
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
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name || !!invalid || pending}>
              Create router
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
