const NUMBERED = /^[efghij]/.test(new URLSearchParams(window.location.search).get("proto") ?? "");
const TIDY = /^[ghij]/.test(new URLSearchParams(window.location.search).get("proto") ?? "");
const NORAIL = /^i[34]/.test(new URLSearchParams(window.location.search).get("proto") ?? "");
export const protoJobs: { now: number[] } = { now: [] };
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { balanceStepProviders, stepMethod, type UsageMethod } from "@relayrunner/providers/catalog";
import { balanceText, METHOD_LABELS } from "@/lib/usage-methods";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  DEFAULT_LIMIT_PERCENT,
  DEFAULT_RESET_DAY,
  FREE_MINUTES,
  type FreeMinutesProvider,
  hasMinutesLimit,
  hasSpendLimit,
  isFreeMinutesProvider,
  isStrictLimit,
  STALE_MINUTES_HOURS,
  MACHINE_RUNNER_LABELS,
  MACHINE_RUNNERS,
  type MachineRunners,
  machineRunnersOf,
  machineStepLabel,
  maxRunningOf,
  maxWaitOf,
  nextReset,
  RUNNER_LABELS,
  queuesJobs,
  runningText,
  stepMachineRunners,
  type RunnerKey,
  type RunnerStep,
  type RunningMax,
} from "@relayrunner/runner-order";
import {
  BALANCE_KEY,
  BILLING_PROVIDERS,
  HOSTED_PROVIDER_IDS,
  type HostedProviderId,
  isBillingProvider,
  isSandboxProvider,
} from "@relayrunner/providers";
import { useFlag } from "@/lib/use-flag";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useBlocker, useRouter } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GripVerticalIcon,
  MoreHorizontalIcon,
  PlusIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Fragment, type ReactNode, useState, useSyncExternalStore } from "react";
import { ProviderMark } from "@/components/providers";
import { limitSuggestion, planLimit } from "@/lib/running-limit";
import { RunningLimitDialog } from "@/components/running-limit-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TipHead, TipNote, TipRow } from "@/components/chart-parts";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { hasQuota, unavailableText, type AccountUsage } from "@/lib/actions-usage";
import { capacity } from "@/lib/capacity";
import {
  handoffText,
  minutesLeftOut,
  nowhereToSpill,
  stepSpend,
  uncappedGitHubText,
  unreachableText,
  withMaxRunning,
  withMaxWait,
} from "@/lib/spend-caps";
import {
  allFreeMinutesQuery,
  freeMinutesUnit,
  counted,
  type DirectMinutes,
  type FreeMinutes,
  type FreeMinutesByProvider,
  noFreeMinutes,
} from "@/lib/free-minutes";
import { AppError } from "@relayrunner/errors";
import type { LongWait } from "@relayrunner/api-types";
import type { Machine } from "@/lib/machines";
import { catalogProviders, providerInfo } from "@/lib/provider-catalog";
import { Seal } from "@/components/provider-trust";
import { previewRoute, type StepVerdict } from "@/lib/route-preview";
import { saveRunnerOrder } from "@/lib/runner-order";
import { type ProviderSpend, resetProviderSpend, setResetDay } from "@/lib/provider-spend";
import { runsOutAt } from "@/lib/minutes-pace";
import { shortDate, utcShortDate } from "@/lib/time-zone";
import { cn } from "@/lib/utils";

type SaveStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved"; reloading?: boolean }
  | { kind: "error"; message: string; outdated?: boolean };

/**
 * The runner order as a chain: each step hands a job to the next when it can't take it. Each step
 * says whether the next job would stop there; beside it, `aside`.
 */
export function RunnerOrderEditor({
  workspaceId,
  repo,
  name,
  follows = false,
  switching = false,
  order,
  version,
  isDefault,
  editable,
  machines,
  accounts,
  freeMinutes = {},
  rejectedTokens = [],
  oneJobProviders = [],
  balanceLow = false,
  balanceSpend = null,
  installedApps = null,
  spend = null,
  waits = [],
  methods = false,
  operator = false,
  above = null,
  below = null,
  aside = null,
}: {
  workspaceId: string;
  /** The repo whose order this is, or none for the workspace's. */
  repo?: string;
  /** The router config whose order this is (`router: <name>` on a relay), or none. */
  name?: string;
  /** The repo follows the workspace's order: saving a change gives it its own. */
  follows?: boolean;
  /** Another repo's order is loading: this one stays up, dimmed. */
  switching?: boolean;
  order: { steps: RunnerStep[] };
  /** The order's version, which a save sends so it can't replace a newer order. */
  version?: string;
  isDefault: boolean;
  /** Owners and admins change the order (#134); members read it. The API refuses a member's save. */
  editable: boolean;
  /** The machines' live status, or null while it loads (the Self-hosted step shows no badge). */
  machines: Machine[] | null;
  /** This month's Actions minutes per connected GitHub account (#116). */
  accounts: AccountUsage[];
  /**
   * This month's free minutes on Blacksmith and Groundbox, from their connections; a provider's is
   * null when it couldn't be read.
   */
  freeMinutes?: FreeMinutesByProvider;
  /** Providers whose account link's token they stopped accepting. */
  rejectedTokens?: readonly string[];
  /** Providers that get one job at a time, as no working key shows the account can run more. */
  oneJobProviders?: readonly string[];
  /** The balance can't cover another runner, so the Balance step warns. */
  balanceLow?: boolean;
  /** What the balance paid each provider this month, in millionths of a dollar, or null when unread. */
  balanceSpend?: Record<string, number> | null;
  /** The providers whose GitHub App the org has installed, or null when we can't tell. */
  installedApps?: HostedProviderId[] | null;
  /**
   * What the workspace spent on each usage-billed provider this UTC month, in dollars at list
   * prices, or null when it couldn't be read (those steps then show no spend).
   */
  spend?: ProviderSpend | null;
  /** How many jobs waited long on each provider lately, for suggesting a running limit. */
  waits?: LongWait[];
  /** Under each provider step, the usage method it runs through (behind `provider-api`). */
  methods?: boolean;
  /** A RelayRunner operator is looking: "Add runner" offers Hidden providers too, marked. */
  operator?: boolean;
  /** Over the order and the aside: which order it is. */
  above?: ReactNode;
  /** Under the order, in its column: the page's jobs. */
  below?: ReactNode;
  /** Beside the order: the page's setup card. */
  aside?: ReactNode;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState({ steps: order.steps, isDefault, version });
  // Each step gets its own id: a provider can appear any number of times, so its key can't be one.
  const [items, setItems] = useState(() => withIds(order.steps));
  const steps = items.map((item) => item.step);
  const [status, setStatus] = useState<SaveStatus>({ kind: "idle" });
  // "Add runner", opened from its button or from "Add a fallback" when nothing takes jobs after
  // the caps. Picking a runner adds it at the end, past the last cap.
  const [addOpen, setAddOpen] = useState(false);
  const dirty = JSON.stringify(steps) !== JSON.stringify(saved.steps);
  // Leaving with unsaved changes asks first: a reload or closed tab gets the browser's own prompt,
  // a link in the app gets ours. Picking another repo's order is a navigation too.
  const leaving = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
    withResolver: true,
  });
  const preview = previewRoute(steps, machines, accounts, freeMinutes, {
    spend,
    installedApps,
  });
  const limits = limitAvailability(accounts);
  // Every cloud step has a cap, so jobs past the last one have nowhere to go. Read from the order
  // as edited, so the row comes and goes as caps and steps change.
  const spill = nowhereToSpill(steps);
  // A change made now would be lost when the page remounts the editor with the saved order.
  const saving = status.kind === "saving" || (status.kind === "saved" && !!status.reloading);

  function change(next: StepItem[]) {
    // A keyboard drag started before the save can still drop.
    if (saving) return;
    setItems(next);
    setStatus({ kind: "idle" });
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    const from = items.findIndex((item) => item.id === active.id);
    const to = items.findIndex((item) => item.id === over.id);
    change(arrayMove(items, from, to));
  }

  async function save() {
    setStatus({ kind: "saving" });
    try {
      const result = await saveRunnerOrder(
        workspaceId,
        { steps, version: saved.version },
        { repo, router: name },
      );
      setSaved({
        steps: result.order.steps,
        isDefault: result.isDefault,
        version: result.version,
      });
      setStatus({ kind: "saved", reloading: true });
      // Cached loader data (this page's, the Runners page's) still holds the old order. `sync`
      // waits for the loaders, which otherwise reload in the background.
      await router.invalidate({ sync: true });
      setStatus({ kind: "saved" });
    } catch (error) {
      const code = error instanceof AppError ? error.code : null;
      const outdated = code === "RUNNER_ORDER_CHANGED";
      const message =
        error instanceof AppError && (outdated || code === "RUNNER_ORDER_INVALID")
          ? error.message
          : "Couldn't save the order. Try again.";
      setStatus({ kind: "error", message, outdated });
    }
  }

  const missingRunners = MACHINE_RUNNERS.filter(
    (kind) => !steps.some((step) => stepMachineRunners(step).includes(kind)),
  );
  // The one kind of machine the order doesn't take yet, which "Add runner" adds as its own step.
  const only = missingRunners.length === 1 ? missingRunners[0] : undefined;
  const onCount = steps.filter((step) => !step.skipped).length;
  function addStep(key: RunnerKey) {
    // A provider already in the order comes back capped, ready to be the next tier.
    const again = steps.some((step) => step.key === key);
    // Cast: with more than 25 keys, TypeScript no longer checks `{ key }` against each step kind.
    const step = (
      again && hasMinutesLimit(key) ? { key, limit: { percent: DEFAULT_LIMIT_PERCENT } } : { key }
    ) as RunnerStep;
    add(step);
  }
  const add = (step: RunnerStep) => change([...items, ...withIds([step])]);
  // Only providers operators made Live (Admin › Providers), and for operators the Hidden ones too,
  // to try in a workspace first. A Hidden one already in the order can be added again by anyone.
  // Ones whose GitHub app the org has installed come first; the rest wait in a submenu, still
  // addable to try out an order. While we can't tell, they all stay at the top.
  const clouds = HOSTED_PROVIDER_IDS.filter(
    (id) => operator || providerInfo(id).status === "live" || steps.some((step) => step.key === id),
  );
  const connectedClouds = installedApps
    ? clouds.filter((id) => installedApps.includes(id))
    : clouds;
  const otherClouds = installedApps ? clouds.filter((id) => !installedApps.includes(id)) : [];
  // Balance is the only step paid from the balance. Modal starts its sandboxes in the workspace's own
  // account.
  const balanceOn = useFlag("provider-api");
  const modalOn = useFlag("provider-modal");

  return (
    <div className="grid gap-5">
      {/* Which order this is sits over both columns, so the order and the aside start level. */}
      {above && <div className="-mb-2">{above}</div>}
      <div className="flex flex-wrap items-start gap-6">
        <div className="grid min-w-0 flex-[1_1_480px] gap-1.5">
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
            <SortableContext
              items={items.map((item) => item.id)}
              strategy={verticalListSortingStrategy}
            >
              <div
                aria-busy={switching || saving}
                // Unlike pointer-events, this also keeps the keyboard out.
                inert={saving}
                className={cn(
                  "@container/order overflow-hidden rounded-lg border bg-card transition-opacity",
                  (switching || saving) && "pointer-events-none opacity-60",
                )}
              >
                <StepHeader />
                <ol className="divide-y" aria-label="Runner order">
                  {items.map(({ id, step }, index) => (
                    <StepRow
                      key={id}
                      id={id}
                      step={step}
                      unreachable={unreachableText(steps, index)}
                      uncapped={NUMBERED ? null : uncappedGitHubText(steps, index, accounts)}
                      waiting={limitSuggestion(
                        steps,
                        index,
                        waits,
                        (key) => !appMissing(key, installedApps),
                      )}
                      handoff={index > 0 ? handoffText(steps[index - 1]!) : null}
                      index={index}
                      count={steps.length}
                      lastOn={!step.skipped && onCount === 1}
                      takenRunners={steps.flatMap((other, i) =>
                        i === index ? [] : stepMachineRunners(other),
                      )}
                      verdict={preview.steps[index]}
                      editable={editable}
                      accounts={accounts}
                      limits={limits}
                      machines={machines}
                      freeMinutes={freeMinutes}
                      tokenRejected={rejectedTokens.includes(step.key)}
                      oneJob={oneJobProviders.includes(step.key)}
                      balanceLow={balanceLow && step.key === BALANCE_KEY}
                      balanceSpend={balanceSpend}
                      method={methods ? shownMethod(step.key) : null}
                      spend={spend}
                      appMissing={appMissing(step.key, installedApps)}
                      onChange={(next) =>
                        change(
                          items.map((item, i) =>
                            i === index ? { id: item.id, step: next } : item,
                          ),
                        )
                      }
                      onResetSpend={() =>
                        resetProviderSpend(workspaceId, step.key as HostedProviderId).then(() =>
                          router.invalidate(),
                        )
                      }
                      onResetDay={(day) =>
                        setResetDay(workspaceId, step.key as HostedProviderId, day).then(() =>
                          Promise.all([
                            router.invalidate(),
                            queryClient.invalidateQueries(allFreeMinutesQuery),
                          ]),
                        )
                      }
                      onMove={(by) => change(arrayMove(items, index, index + by))}
                      onRemove={() => change(items.filter((_, i) => i !== index))}
                    />
                  ))}
                </ol>
                {spill && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t bg-muted/40 py-1.5 pr-3 pl-[3.25rem] text-[11.5px]">
                    {NUMBERED ? (
                      <TriangleAlertIcon aria-hidden className="size-3.5 text-run" />
                    ) : (
                      <ArrowDownIcon aria-hidden className="size-3 text-run" />
                    )}
                    <p className="min-w-0 flex-1">
                      <span className="block text-run">
                        {spill.after}, jobs have nowhere to go.
                      </span>
                      <span className="block text-muted-foreground">
                        They fail with "no eligible runner"
                        {spill.machine ? " unless one of your machines is free" : ""}.
                      </span>
                    </p>
                    {editable && (
                      <Button size="xs" variant="outline" onClick={() => setAddOpen(true)}>
                        Add a fallback
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </SortableContext>
          </DndContext>

          {editable && (
            <DropdownMenu open={addOpen} onOpenChange={setAddOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-1 justify-self-start text-muted-foreground"
                  disabled={saving}
                >
                  <PlusIcon aria-hidden />
                  Add runner
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64">
                {/* Self-hosted machines come once each: one step for both kinds, or one for the
                    kind the order doesn't have yet. */}
                <AddItem
                  runner="machine"
                  label={only ? MACHINE_RUNNER_LABELS[only] : undefined}
                  note={
                    only
                      ? MACHINE_NOTES[only]
                      : missingRunners.length === 0
                        ? "Already in the order"
                        : SELF_HOSTED_NOTE
                  }
                  disabled={missingRunners.length === 0}
                  onSelect={() =>
                    add(only ? { key: "machine", runners: only } : { key: "machine" })
                  }
                />
                <AddItem
                  runner="github"
                  note="GitHub's own runners"
                  disabled={false}
                  onSelect={() => addStep("github")}
                />
                {(balanceOn || modalOn) && <DropdownMenuSeparator />}
                {balanceOn && (
                  <AddItem
                    runner={BALANCE_KEY}
                    note="RelayRunner picks the provider"
                    disabled={steps.some((step) => step.key === BALANCE_KEY)}
                    onSelect={() => addStep(BALANCE_KEY)}
                  />
                )}
                {modalOn && (
                  <AddItem
                    runner="modal"
                    note="Sandboxes in your own Modal account"
                    disabled={steps.some((step) => step.key === "modal")}
                    onSelect={() => addStep("modal")}
                  />
                )}
                {connectedClouds.length > 0 && <DropdownMenuSeparator />}
                {connectedClouds.map((id) => (
                  <AddItem
                    key={id}
                    runner={id}
                    hidden={operator && providerInfo(id).status !== "live"}
                    disabled={false}
                    onSelect={() => addStep(id)}
                  />
                ))}
                {otherClouds.length > 0 && (
                  <>
                    <DropdownMenuSeparator />
                    <NotConnected clouds={otherClouds} operator={operator} onAdd={addStep} />
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {below && <div className="mt-4 grid">{below}</div>}
        </div>

        {aside}
      </div>

      {(dirty || status.kind !== "idle") && (
        <div
          className={cn(
            "sticky bottom-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-secondary px-4 py-2.5 shadow-lg",
            dirty ? "border-go-edge" : "border-border",
          )}
        >
          <span role="status" className="text-sm">
            {status.kind === "error" ? (
              <span className="text-destructive">{status.message}</span>
            ) : status.kind === "saved" && !dirty ? (
              <span className="text-muted-foreground">Order saved.</span>
            ) : follows ? (
              <span className="text-muted-foreground">
                These changes apply only to {repo}, and it stops using the workspace order.
              </span>
            ) : (
              <span className="text-muted-foreground">
                You changed {name ? `the ${name} router config` : "the runner order"}.
              </span>
            )}
          </span>
          {status.kind === "error" && status.outdated ? (
            // The newer order's version remounts the editor, dropping these changes.
            <Button size="sm" onClick={() => void router.invalidate()}>
              Load newer order
            </Button>
          ) : (
            dirty && (
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => change(withIds(saved.steps))}
                >
                  Discard
                </Button>
                <Button size="sm" disabled={status.kind === "saving"} onClick={() => void save()}>
                  {status.kind === "saving" ? "Saving…" : follows ? "Apply" : "Save order"}
                </Button>
              </div>
            )
          )}
        </div>
      )}

      <Dialog
        open={leaving.status === "blocked"}
        onOpenChange={(open) => !open && leaving.reset?.()}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Leave without saving?</DialogTitle>
            <DialogDescription>
              You changed the runner order but didn't save it. Jobs keep using the saved order until
              you do.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => leaving.proceed?.()}>
              Leave without saving
            </Button>
            <Button onClick={() => leaving.reset?.()}>Keep editing</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

type StepItem = { id: string; step: RunnerStep };

let nextStepId = 0;
const withIds = (steps: RunnerStep[]): StepItem[] =>
  steps.map((step) => ({ id: `step-${nextStepId++}`, step }));

/** What the Self-hosted step covers: runners added from GitHub and machines connected with the CLI. */
const SELF_HOSTED_NOTE = "Your personal runners and shared runners";
/** What a Self-hosted step narrowed to one kind covers. */
const MACHINE_NOTES: Record<MachineRunners, string> = {
  personal: "Mac app and CLI machines, for their owner's jobs",
  shared: "Shared machines and runners from GitHub",
};

function AddItem({
  runner,
  label = RUNNER_LABELS[runner],
  note,
  method,
  hidden = false,
  disabled,
  onSelect,
}: {
  runner: RunnerKey;
  label?: string;
  note?: string;
  /** How the Router would pay for it, when that's worth naming (as on the step). */
  method?: UsageMethod;
  /** Marks a provider only operators are offered. */
  hidden?: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem
      disabled={disabled}
      onSelect={onSelect}
      className={cn(
        "grid grid-cols-[auto_1fr] gap-x-2.5 gap-y-0.5",
        note ? "items-start" : "items-center",
      )}
    >
      <ProviderMark provider={runner} className={cn(note && "row-span-2 mt-0.5")} />
      <span className="flex items-center gap-1.5">
        {label}
        {/* A menu has no room for the seal's card; the provider's page has it. */}
        {providerInfo(runner).trust === "verified" && <Seal className="size-3.5" />}
        {method && <StepMethod method={method} />}
        {hidden && <Badge variant="idle">Hidden</Badge>}
      </span>
      {note && <span className="text-xs text-muted-foreground">{note}</span>}
    </DropdownMenuItem>
  );
}

/**
 * Runner clouds whose GitHub app the org hasn't installed, kept out of the way but still addable.
 * A flyout where there's room beside the menu; on a phone, which has none, they open in place.
 */
function NotConnected({
  clouds,
  operator,
  onAdd,
}: {
  clouds: HostedProviderId[];
  operator: boolean;
  onAdd: (id: HostedProviderId) => void;
}) {
  const wide = useWide();
  const [open, setOpen] = useState(false);
  const label = (
    <>
      Not connected
      <span className="text-xs text-muted-foreground tabular-nums">{clouds.length}</span>
    </>
  );
  const list = clouds.map((id) => (
    <AddItem
      key={id}
      runner={id}
      note={`Needs ${RUNNER_LABELS[id]}'s GitHub app`}
      hidden={operator && providerInfo(id).status !== "live"}
      disabled={false}
      onSelect={() => onAdd(id)}
    />
  ));
  if (wide)
    return (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>{label}</DropdownMenuSubTrigger>
        <DropdownMenuSubContent
          collisionPadding={8}
          className="max-h-(--radix-dropdown-menu-content-available-height) w-64 overflow-y-auto"
        >
          {list}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  return (
    <>
      <DropdownMenuItem
        aria-expanded={open}
        onSelect={(event) => {
          event.preventDefault();
          setOpen(!open);
        }}
      >
        {label}
        <ChevronDownIcon
          aria-hidden
          className={cn("ml-auto transition-transform", open && "rotate-180")}
        />
      </DropdownMenuItem>
      {open && list}
    </>
  );
}

/** Whether the screen has room for a submenu beside a menu (Tailwind's `sm` and up). */
const WIDE = "(min-width: 640px)";
function useWide() {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(WIDE);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => window.matchMedia(WIDE).matches,
    () => true,
  );
}

/**
 * Whether a GitHub step can use a minutes limit: only when some connected account has a quota
 * we know. When none does, `blocked` is the one line saying why, and `fixable` whether the
 * GitHub settings page has a way to fix it.
 */
type LimitAvailability = { allowed: true } | { allowed: false; blocked: string; fixable: boolean };

function limitAvailability(accounts: AccountUsage[]): LimitAvailability {
  if (accounts.some(hasQuota)) return { allowed: true };
  const blocked = (text: string, fixable = true) => ({
    allowed: false as const,
    blocked: text,
    fixable,
  });
  if (accounts.length === 0) return blocked("Connect a GitHub account first.");
  const reasons = new Set(accounts.map((account) => account.reason));
  if (reasons.has("missing_permission"))
    return blocked("Install RelayRunner Spend to share your org's billing.");
  if (reasons.has("sign_in_needed"))
    return blocked("Sign in again to share your account's minutes.");
  if (reasons.has("enterprise")) return blocked("Needs RelayRunner on your enterprise.");
  if (reasons.has("enterprise_permission"))
    return blocked("Your enterprise needs to accept RelayRunner's billing permission.");
  if (reasons.has("not_read_yet")) return blocked("Waiting for the first minutes reading.", false);
  return blocked("Your GitHub plan's minutes aren't known.");
}

// The order's columns: drag grip, runner, usage this month, spend cap, options.
// The aside can leave as little room as a phone. Move usage below the runner in that case.
const GRID = NORAIL
  ? "grid-cols-[1.25rem_minmax(0,1fr)_5rem_19rem_8rem_1.5rem] gap-x-6"
  : TIDY
    ? "grid-cols-[1.25rem_minmax(0,1fr)_12.5rem_7rem_1.5rem] gap-x-4"
    : "grid-cols-[1.25rem_minmax(0,1fr)_5.5rem_1.5rem] gap-x-2 @min-[34rem]/order:grid-cols-[1.25rem_minmax(9rem,1fr)_minmax(0,14rem)_5.5rem_1.5rem] @min-[34rem]/order:gap-x-3";

/** The order's column headings, once over the rows. */
function StepHeader() {
  return (
    <div
      aria-hidden
      className={cn("grid items-center border-b px-3 py-2 text-xs text-muted-foreground", GRID)}
    >
      <span />
      <span>Runner</span>
      {NORAIL && <span className="text-right">Jobs, 7d</span>}
      {TIDY ? (
        <span className="grid grid-cols-[4.5rem_1fr]">
          <span className="text-right">Used</span>
        </span>
      ) : (
        <span className="@max-[34rem]/order:hidden">Usage</span>
      )}
      <span className={TIDY ? "pl-1.5" : ""}>{TIDY ? "Limit" : "Cap"}</span>
      <span />
    </div>
  );
}

function StepRow({
  id,
  step,
  unreachable,
  uncapped,
  waiting,
  handoff,
  index,
  count,
  lastOn,
  takenRunners,
  verdict,
  editable,
  accounts,
  limits,
  machines,
  freeMinutes,
  tokenRejected,
  oneJob,
  balanceLow,
  balanceSpend,
  spend,
  method,
  appMissing,
  onChange,
  onResetSpend,
  onResetDay,
  onMove,
  onRemove,
}: {
  id: string;
  step: RunnerStep;
  /** Why no job can reach this step, or null. */
  unreachable: string | null;
  /** What a GitHub-hosted step risks without a cap, or null when it has one. */
  uncapped: string | null;
  /** Jobs that kept waiting there lately, when a running limit would help, or null. */
  waiting: ReturnType<typeof limitSuggestion>;
  /** Above the row: what sends a job here from the step before, or null for the first step. */
  handoff: string | null;
  index: number;
  count: number;
  /** The only step turned on: turning it off too would leave nothing to take a job. */
  lastOn: boolean;
  /** The kinds of machine other Self-hosted steps already take, so this one can't take them too. */
  takenRunners: MachineRunners[];
  verdict: StepVerdict | undefined;
  editable: boolean;
  accounts: AccountUsage[];
  limits: LimitAvailability;
  machines: Machine[] | null;
  freeMinutes: FreeMinutesByProvider;
  /** The provider stopped accepting its account link's token. */
  tokenRejected: boolean;
  /** The Router sends the provider one job at a time, as nothing says it can run more. */
  oneJob: boolean;
  /** A partner provider whose runner the workspace's balance can't cover, so the Router skips it. */
  balanceLow: boolean;
  /** What the balance paid each provider this month, for the Balance step. */
  balanceSpend: Record<string, number> | null;
  /** The usage method the step runs its provider through, or null for none to show. */
  method: UsageMethod | null;
  spend: ProviderSpend | null;
  /** A hosted provider whose GitHub App the org doesn't have, so its runners never start. */
  appMissing: boolean;
  onChange: (step: RunnerStep) => void;
  /** Starts the step's provider's one-time limit over at $0. */
  onResetSpend: () => Promise<unknown>;
  /** Sets the day of the month the step's provider resets on. */
  onResetDay: (day: number) => Promise<unknown>;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: !editable });
  const [limiting, setLimiting] = useState(false);
  const [showProviders, setShowProviders] = useState(false);
  const pool = step.key === BALANCE_KEY ? balanceStepProviders(catalogProviders()) : null;
  const running = maxRunningOf(step);
  const label = machineStepLabel(step);
  const free = isFreeMinutesProvider(step.key) ? (freeMinutes[step.key] ?? null) : null;
  const skip = verdict?.skip ?? null;
  const limited = "limit" in step && !!step.limit;
  const warning =
    (limited && isFreeMinutesProvider(step.key)
      ? freeMinutesWarning(step.key, free, isStrictLimit(step))
      : null) ?? (tokenRejected ? rejectedTokenWarning(step.key) : null);
  const account = githubAccount(accounts);
  const plan = planLimit(step.key, account);
  const unapplied =
    limited &&
    step.key === "github" &&
    account &&
    account.status !== "ok" &&
    account.reason !== "not_read_yet"
      ? `${
          isStrictLimit(step)
            ? `The strict cap goes by the last count for up to ${STALE_MINUTES_HOURS} hours, then skips this step.`
            : "The cap isn't applied right now."
        } ${unavailableText(account)}`
      : uncapped;
  const notes = [
    step.key === "machine" && step.runners ? MACHINE_NOTES[step.runners] : null,
    unreachable,
    // The row between two steps says the wait; the last step has no row after it.
    (running || maxWaitOf(step) !== undefined) && index === count - 1
      ? "Add a runner below this one to take new jobs while this one is busy."
      : null,
    oneJob
      ? "Gets one job at a time, until a connected key shows your account can run more."
      : null,
    appMissing ? "Install its GitHub app so the Router can send jobs here." : null,
  ].filter((note) => note !== null);

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "relative grid grid-cols-[minmax(0,1fr)] bg-card",
        isDragging && "z-10 shadow-lg ring-1 ring-ring/40",
      )}
    >
      {handoff && !NUMBERED && (
        <div className="flex items-center gap-1.5 border-b bg-muted/40 py-1 pr-3 pl-10 @min-[34rem]/order:pl-[3.25rem] text-[11.5px] text-muted-foreground">
          <ArrowDownIcon aria-hidden className="size-3 shrink-0" />
          {handoff}
        </div>
      )}
      <div
        className={cn(
          "group/row grid items-center gap-y-1.5 px-3",
          NUMBERED ? "min-h-14 py-3" : "py-2.5",
          GRID,
        )}
      >
        {editable ? (
          <button
            ref={setActivatorNodeRef}
            type="button"
            aria-label={`Drag ${label} to reorder`}
            className="flex size-5 cursor-grab touch-none items-center justify-center rounded text-[var(--rr-idle)] hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none active:cursor-grabbing"
            {...attributes}
            {...listeners}
          >
            {NUMBERED && (
              <span className="font-mono text-xs text-muted-foreground tabular-nums group-hover/row:hidden">
                {index + 1}
              </span>
            )}
            <GripVerticalIcon
              aria-hidden
              className={cn("size-4", NUMBERED && "hidden group-hover/row:block")}
            />
          </button>
        ) : (
          <span className="text-center font-mono text-xs text-muted-foreground">{index + 1}</span>
        )}
        <div className={cn("flex min-w-0 items-center gap-2.5", step.skipped && "opacity-60")}>
          <ProviderMark provider={step.key} />
          <div className={NUMBERED ? "flex min-w-0 items-baseline gap-2.5" : "grid min-w-0"}>
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <h2 className="text-sm font-medium wrap-anywhere">
                {pool?.length ? (
                  <button
                    type="button"
                    aria-expanded={showProviders}
                    onClick={() => setShowProviders(!showProviders)}
                    className="flex items-center gap-1 rounded focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                  >
                    {label}
                    <ChevronRightIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 text-muted-foreground transition-transform",
                        showProviders && "rotate-90",
                      )}
                    />
                  </button>
                ) : (
                  label
                )}
              </h2>
              {method && <StepMethod method={method} />}
            </div>
            {verdict?.state === "next" ? (
              <span className="text-[11.5px] whitespace-nowrap text-go">Next job</span>
            ) : skip !== null ? (
              <span
                title={verdict?.reason || undefined}
                className="truncate text-[11.5px] text-[var(--rr-run)]"
              >
                {skip}
              </span>
            ) : pool ? (
              <span className="truncate text-[11.5px] text-muted-foreground">
                {pool.length === 0
                  ? "No providers"
                  : pool.length === 1
                    ? "1 provider"
                    : `${pool.length} providers`}
              </span>
            ) : null}
          </div>
        </div>
        {NORAIL && (
          <span className="text-right text-[13px] tabular-nums">{protoJobs.now[index] ?? 0}</span>
        )}
        <div className="flex min-w-0 items-center gap-2 @max-[34rem]/order:col-[2/-1] @max-[34rem]/order:row-start-2">
          {pool ? (
            <span className={MONO}>
              {balanceSpend
                ? `${balanceText(pool.reduce((sum, { id }) => sum + (balanceSpend[id] ?? 0), 0))} this month`
                : "—"}
            </span>
          ) : (
            <UsageCell
              step={step}
              account={account}
              machines={machines}
              free={free}
              spend={spend}
            />
          )}
        </div>
        <div className="min-w-0">
          {!pool && (
            <CapCell
              step={step}
              tidyMachines={machines}
              editable={editable}
              account={account}
              limits={limits}
              free={free}
              spend={spend}
              onChange={onChange}
              onResetSpend={onResetSpend}
              onResetDay={onResetDay}
            />
          )}
        </div>
        {editable ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-xs" variant="ghost" aria-label={`${label} options`}>
                <MoreHorizontalIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {step.key === "machine" && (
                <>
                  <MachineRunnersItems step={step} taken={takenRunners} onChange={onChange} />
                  <DropdownMenuSeparator />
                </>
              )}
              {queuesJobs(step.key) && (
                <>
                  <MaxWaitItems step={step} onChange={onChange} />
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => setLimiting(true)}>
                    {running
                      ? `Limited to ${runningText(running.limit, running.unit)}`
                      : "Limit running jobs"}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem disabled={index === 0} onSelect={() => onMove(-1)}>
                Move up
              </DropdownMenuItem>
              <DropdownMenuItem disabled={index === count - 1} onSelect={() => onMove(1)}>
                Move down
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {step.skipped ? (
                <DropdownMenuItem onSelect={() => onChange(withoutSkipped(step))}>
                  Use again
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  disabled={lastOn}
                  onSelect={() => onChange({ ...step, skipped: true })}
                >
                  Skip for now
                </DropdownMenuItem>
              )}
              <DropdownMenuItem variant="destructive" disabled={count === 1} onSelect={onRemove}>
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span />
        )}
        {limiting && (
          <RunningLimitDialog
            step={step}
            plan={plan}
            onChange={onChange}
            onClose={() => setLimiting(false)}
          />
        )}
      </div>
      {!!pool?.length && showProviders && (
        <ul aria-label="Balance providers" className="divide-y border-t bg-muted/40">
          {pool.map(({ id, name }) => (
            <li key={id} className={cn("grid items-center px-3 py-2", GRID)}>
              <span />
              <span className="flex min-w-0 items-center gap-2.5 pl-[1.875rem] text-[13px]">
                <ProviderMark provider={id} />
                {name}
              </span>
              <span className={MONO}>
                {balanceSpend ? balanceText(balanceSpend[id] ?? 0) : "—"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {(notes.length > 0 || warning || unapplied || balanceLow || waiting) && (
        <div className="grid gap-1 pr-3 pb-2.5 pl-10 @min-[34rem]/order:pl-[4.5rem] text-xs text-muted-foreground">
          {notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
          {waiting && (
            <WaitingNote
              waiting={waiting}
              plan={plan}
              editable={editable}
              onLimit={() => (plan ? onChange(withMaxRunning(step, plan)) : setLimiting(true))}
            />
          )}
          {(warning || unapplied) && (
            <p className="flex items-start gap-1.5">
              <TriangleAlertIcon
                aria-hidden
                className="mt-px size-3.5 shrink-0 text-[var(--rr-run)]"
              />
              <span>
                {warning?.text ?? unapplied}
                {warning?.setUp && (
                  <>
                    {" "}
                    <Link
                      to="/providers/$provider"
                      params={{ provider: step.key }}
                      search={{ view: "connection" }}
                      className="text-go hover:text-go-hover"
                    >
                      {warning.setUp}
                    </Link>
                  </>
                )}
              </span>
            </p>
          )}
          {balanceLow && (
            <p className="flex items-start gap-1.5">
              <TriangleAlertIcon
                aria-hidden
                className="mt-px size-3.5 shrink-0 text-[var(--rr-run)]"
              />
              <span>
                Your balance is too low, so the Router skips this step.{" "}
                <Link to="/billing" className="text-go hover:text-go-hover">
                  Add funds
                </Link>
              </span>
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/** The usage method a step runs through, when it's worth naming: a subscription is the usual case. */
function shownMethod(key: string): UsageMethod | null {
  const method = stepMethod(key);
  return method === "subscription" ? null : method;
}

/** Beside a provider step's name: how the Router pays for its jobs there. */
function StepMethod({ method }: { method: UsageMethod }) {
  const { label, icon: Icon } = METHOD_LABELS[method];
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] text-muted-foreground">
      <Icon aria-hidden className="size-3" />
      {label}
    </span>
  );
}

/** The workspace's GitHub account: one installation, so one account. */
function githubAccount(accounts: AccountUsage[]) {
  return accounts.find(hasQuota) ?? accounts[0] ?? null;
}

/** Which machines a Self-hosted step takes, as radio items in its options menu. */
function MachineRunnersItems({
  step,
  taken,
  onChange,
}: {
  step: Extract<RunnerStep, { key: "machine" }>;
  taken: MachineRunners[];
  onChange: (step: RunnerStep) => void;
}) {
  const { runners: _, ...rest } = step;
  return (
    <>
      <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
        Takes jobs on
      </DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={step.runners ?? BOTH_RUNNERS}
        onValueChange={(next) =>
          onChange(next === BOTH_RUNNERS ? rest : { ...rest, runners: next as MachineRunners })
        }
      >
        <DropdownMenuRadioItem value={BOTH_RUNNERS} disabled={taken.length > 0}>
          Personal and shared
        </DropdownMenuRadioItem>
        {MACHINE_RUNNERS.map((kind) => (
          <DropdownMenuRadioItem key={kind} value={kind} disabled={taken.includes(kind)}>
            {MACHINE_RUNNER_LABELS[kind]} only
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  );
}

const BOTH_RUNNERS = "both";

/**
 * The waits the menu offers, in minutes. One saved another way (CLI, MCP) is listed too. Other
 * providers get short ones, since the Router moves a job off them after 10 minutes at most.
 */
const waitPresets = (key: RunnerKey) => (key === "github" ? [5, 10, 15, 30] : [2, 5, 8]);
const NO_MAX_WAIT = "never";

/** How long jobs may wait at a hosted step before new ones go to the next, as radio items. */
function MaxWaitItems({
  step,
  onChange,
}: {
  step: RunnerStep;
  onChange: (step: RunnerStep) => void;
}) {
  const wait = maxWaitOf(step);
  const presets = waitPresets(step.key);
  const waits =
    wait === undefined || presets.includes(wait)
      ? presets
      : [...presets, wait].sort((a, b) => a - b);
  return (
    <>
      <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
        Skip when jobs wait
      </DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={wait === undefined ? NO_MAX_WAIT : String(wait)}
        onValueChange={(next) =>
          onChange(withMaxWait(step, next === NO_MAX_WAIT ? undefined : Number(next)))
        }
      >
        <DropdownMenuRadioItem value={NO_MAX_WAIT}>Never</DropdownMenuRadioItem>
        {waits.map((minutes) => (
          <DropdownMenuRadioItem key={minutes} value={String(minutes)}>
            Over {minutes} min
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  );
}

/** The step turned back on, with no `skipped` key left in the saved order. */
function withoutSkipped(step: RunnerStep): RunnerStep {
  const { skipped: _, ...rest } = step;
  return rest;
}

/** Whether a step is a hosted provider the org hasn't installed. False when we can't tell. */
function appMissing(key: RunnerKey, installed: HostedProviderId[] | null) {
  if (
    key === BALANCE_KEY ||
    !installed ||
    key === "machine" ||
    key === "github" ||
    isSandboxProvider(key)
  )
    return false;
  return !installed.includes(key);
}

const n = (x: number) => Math.round(x).toLocaleString("en-US");
const usd = (x: number) =>
  x.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  });
const MONO = "font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums";
/** A bar turns amber once usage reaches this share of what bounds it. */
const WARN_AT = 0.8;

/** Usage against available slots, included minutes or a spend cap. */
function Track({
  used,
  of,
  label,
  tone = "usage",
}: {
  used: number;
  of: number;
  label: string;
  /** "go" for busy job slots, which are good news rather than a cap closing in. */
  tone?: "usage" | "go";
}) {
  const share = of > 0 ? used / of : 1;
  return (
    <div
      role="img"
      aria-label={label}
      className="relative h-1 min-w-4 flex-1 overflow-hidden rounded-full bg-border"
    >
      <div
        className={cn(
          "absolute inset-y-0 left-0 rounded-full",
          tone === "go"
            ? "bg-go"
            : share >= WARN_AT
              ? "bg-[var(--rr-run)]"
              : "bg-muted-foreground/70",
        )}
        style={{ width: `${Math.min(100, share * 100)}%` }}
      />
    </div>
  );
}

function MinutesBar({
  used,
  quota,
  direct,
  unit,
  outAt,
}: {
  used: number;
  quota: number;
  /** Minutes from jobs that skipped the router, named on hover. */
  direct?: DirectMinutes | null;
  /** Named under the bar when the provider doesn't count plain minutes. */
  unit?: string;
  /** When the bar fills at this pace, from `runsOutAt`. */
  outAt: number | null;
}) {
  const text = `${n(used)} / ${n(quota)} min`;
  const note = [
    unit && unit !== "min" ? unit : null,
    outAt === null ? null : `runs out around ${shortDate(outAt)}`,
  ].filter((part) => part !== null);
  return (
    <div className="grid min-w-0 flex-1 gap-0.5">
      <div className="flex min-w-0 items-center gap-2">
        <Track used={used} of={quota} label={`${n(used)} of ${n(quota)} included minutes used`} />
        <span className={MONO}>
          {direct && direct.minutes >= 0.5 ? (
            <DirectHover direct={direct}>{text}</DirectHover>
          ) : (
            text
          )}
        </span>
      </div>
      {note.length > 0 && (
        <span className="text-[11.5px] text-muted-foreground">{note.join(" · ")}</span>
      )}
    </div>
  );
}

function DollarBar({ spent, cap }: { spent: number; cap: number }) {
  return (
    <>
      <Track used={spent} of={cap} label={`${usd(spent)} of the ${usd(cap)} cap spent`} />
      <span className={MONO}>
        {usd(spent)} / ${cap.toLocaleString("en-US")}
      </span>
    </>
  );
}

/** Spend nothing bounds, as a number: a bar would have no end to fill toward. */
function Spent({ spent, included }: { spent: number | null; included?: number | null }) {
  if (spent === null) return <span className={MONO}>—</span>;
  return (
    <span className={MONO}>
      {usd(spent)} spent
      {included ? <span className="opacity-60"> · after {n(included)} incl. min</span> : null}
    </span>
  );
}

/**
 * A step's usage this month. A bar only where something bounds it: included minutes, or a dollar
 * cap. Spend with no cap reads as a number. Self-hosted shows its machines' job slots.
 */
function UsageCell({
  step,
  account,
  machines,
  free,
  spend,
}: {
  step: RunnerStep;
  account: AccountUsage | null;
  machines: Machine[] | null;
  free: FreeMinutes | null;
  spend: ProviderSpend | null;
}) {
  if (TIDY) return <TidyUsage {...tidyOf(step, account, machines, free, spend)} />;
  if (step.key === "machine") return <Slots machines={machines} runners={step.runners} />;
  const cap = capOf(step);
  if (step.key === "github") {
    if (!account) return <span className={MONO}>—</span>;
    const quota = hasQuota(account) ? account.quotaMinutes! : null;
    const billed = account.netAmount;
    if (cap.kind === "usd") return <DollarBar spent={billed} cap={cap.usd} />;
    if (quota !== null && (isMinutesCap(cap) || account.overageAmount === 0)) {
      const shown = barQuota(cap, quota);
      const { projection } = account;
      return (
        <MinutesBar
          used={account.usedMinutes}
          quota={shown}
          outAt={runsOutAt(
            account.usedMinutes,
            shown,
            account.cycleStart,
            projection?.resetsAt ?? null,
            Date.now(),
            // GitHub's own forecast is for the included minutes, not for a smaller cap.
            projection && shown === quota ? projection.runsOutAt : undefined,
          )}
        />
      );
    }
    return <Spent spent={billed} included={quota} />;
  }
  const spent =
    spend && !isSandboxProvider(step.key)
      ? (stepSpend(spend, step, minutesLeftOut(step.key, free)) ?? 0)
      : null;
  if (isFreeMinutesProvider(step.key)) {
    const reason = free?.reason;
    if (cap.kind === "usd")
      return spent === null ? <Spent spent={null} /> : <DollarBar spent={spent} cap={cap.usd} />;
    if (counted(free)) {
      if (cap.kind !== "none" || free.usedMinutes < free.quotaMinutes)
        return (
          <MinutesBar
            used={free.usedMinutes}
            quota={barQuota(cap, free.quotaMinutes)}
            direct={free.direct}
            unit={freeMinutesUnit(step.key)}
            outAt={runsOutAt(
              free.usedMinutes,
              barQuota(cap, free.quotaMinutes),
              free.cycleStart,
              free.resetsAt,
              Date.now(),
            )}
          />
        );
      return <Spent spent={spent} included={free.quotaMinutes} />;
    }
    if (reason === "not_connected")
      return (
        <Link
          to="/providers/$provider"
          params={{ provider: step.key }}
          search={{ view: "connection" }}
          className="text-xs whitespace-nowrap text-go hover:text-go-hover"
        >
          Connect to count minutes
        </Link>
      );
    return <Spent spent={spent} />;
  }
  if (cap.kind === "usd" && spent !== null) return <DollarBar spent={spent} cap={cap.usd} />;
  return <Spent spent={hasSpendLimit(step.key) ? spent : null} />;
}

function tidyOf(
  step: RunnerStep,
  account: AccountUsage | null,
  machines: Machine[] | null,
  free: FreeMinutes | null,
  spend: ProviderSpend | null,
) {
  const cap = capOf(step);
  if (step.key === "machine") {
    const each = (machines ?? [])
      .filter((m) => !m.revokedAt && !m.paused && m.status?.online)
      .map((m) => capacity(m.status));
    const of = each.reduce((sum, m) => sum + m.slots, 0);
    const used = each.reduce((sum, m) => sum + Math.min(m.running, m.slots), 0);
    return { used, of, text: `${n(used)}`, limit: `${n(of)} slots`, tone: "go" as const };
  }
  if (step.key === "github") {
    if (isMinutesCap(cap)) {
      const of = account?.quotaMinutes ?? 0;
      const used = account?.usedMinutes ?? 0;
      return { used, of, text: n(used), limit: `${n(of)} min` };
    }
    return { used: 0, of: null, text: usd(account?.netAmount ?? 0), limit: "No limit" };
  }
  const spent = spend ? (stepSpend(spend, step, minutesLeftOut(step.key, free)) ?? 0) : 0;
  return cap.kind === "usd"
    ? { used: spent, of: cap.usd, text: usd(spent), limit: `$${n(cap.usd)}` }
    : { used: spent, of: null, text: usd(spent), limit: "No limit" };
}
function TidyUsage({ used, of, text, tone }: ReturnType<typeof tidyOf>) {
  return (
    <div className="grid w-full grid-cols-[4.5rem_1fr] items-center gap-4">
      <span className="text-right text-[13px] tabular-nums">{text}</span>
      {of !== null ? (
        <div className="flex">
          <Track used={used} of={of} tone={tone} label={text} />
        </div>
      ) : (
        <span />
      )}
    </div>
  );
}

/** Show current slot usage for the online, unpaused machines this step can use. */
function Slots({ machines, runners }: { machines: Machine[] | null; runners?: MachineRunners }) {
  if (!machines) return <span className={MONO}>—</span>;
  const ready = machines.filter(
    (machine) =>
      !machine.revokedAt &&
      !machine.paused &&
      machine.status?.online &&
      (!runners || machineRunnersOf(machine) === runners),
  );
  if (ready.length === 0) return <span className={MONO}>None online</span>;
  const each = ready.map((machine) => {
    const { slots, running } = capacity(machine.status);
    return { machine, slots, busy: Math.min(running, slots) };
  });
  const total = each.reduce((sum, m) => sum + m.slots, 0);
  const busy = each.reduce((sum, m) => sum + m.busy, 0);
  const unit = total === 1 ? "slot" : "slots";
  return (
    <>
      <Track used={busy} of={total} tone="go" label={`${busy} of ${total} job ${unit} in use`} />
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              MONO,
              "-my-1 py-1 underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
            )}
          >
            {n(busy)} / {n(total)} {unit} used
            <span className="sr-only">, show slots by machine</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          collisionPadding={12}
          aria-label="Slots by machine"
          className="max-h-[var(--radix-popover-content-available-height)] overflow-y-auto text-xs"
        >
          <TipHead title={`${n(total - busy)} of ${n(total)} ${unit} free`} />
          <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5">
            {each.map(({ machine, slots, busy }) => (
              <Fragment key={machine.id}>
                <dt className="text-muted-foreground wrap-anywhere">{machine.name}</dt>
                <dd className="text-right tabular-nums">
                  {n(slots - busy)} of {n(slots)} free
                </dd>
              </Fragment>
            ))}
          </dl>
        </PopoverContent>
      </Popover>
    </>
  );
}

/**
 * A step's spend cap in one shape. `zero` stops at the included or free minutes (a minutes limit
 * at 100%), `minutes` before them; `percent` is a saved minutes limit under 100%, which the CLI and
 * agents can still set. `usd` is what's spent past the included or free minutes.
 */
type Cap =
  | { kind: "free" }
  // `strict`: the step also passes jobs on while its minutes can't be read.
  | { kind: "zero"; strict?: true }
  | { kind: "minutes"; minutes: number; strict?: true }
  | { kind: "percent"; percent: number; strict?: true }
  // Without `pastFree` a provider's free minutes count too, as in caps saved before it existed.
  | { kind: "usd"; usd: number; once?: true; pastFree?: true }
  | { kind: "none" };

const isMinutesCap = (cap: Cap) =>
  cap.kind === "zero" || cap.kind === "minutes" || cap.kind === "percent";

/** Where a minutes bar ends: the cap's own minutes, or the whole quota. */
const barQuota = (cap: Cap, quota: number) =>
  cap.kind === "minutes" ? Math.min(cap.minutes, quota) : quota;

function capOf(step: RunnerStep): Cap {
  if (step.key === "machine") return { kind: "free" };
  if ("limit" in step && step.limit) {
    const { percent, minutes, strict } = step.limit;
    if (minutes) return { kind: "minutes", minutes, strict };
    return percent >= 100 ? { kind: "zero", strict } : { kind: "percent", percent, strict };
  }
  if ("spendLimit" in step && step.spendLimit) {
    return { kind: "usd", ...step.spendLimit };
  }
  return { kind: "none" };
}

/** The step with `cap` in place of its own, and everything else as it was. */
function withCap(step: HostedStep | Extract<RunnerStep, { key: "github" }>, cap: Cap): RunnerStep {
  const { limit: _, spendLimit: __, ...base } = step as Extract<RunnerStep, { key: "github" }>;
  if (isMinutesCap(cap)) {
    const limit = {
      percent: cap.kind === "percent" ? cap.percent : 100,
      ...(cap.kind === "minutes" && { minutes: cap.minutes }),
      ...(cap.strict && { strict: true }),
    };
    return { ...base, limit } as RunnerStep;
  }
  if (cap.kind === "usd")
    return {
      ...base,
      spendLimit: {
        usd: cap.usd,
        ...(cap.once && { once: true }),
        ...(cap.pastFree && { pastFree: true }),
      },
    } as RunnerStep;
  return base as RunnerStep;
}

type HostedStep = Exclude<RunnerStep, { key: "machine" | "github" }>;

/** A cap as its cell reads: "$0", "$10", "1,500 min", "80% of min", or "Free" for Self-hosted. */
function capLabel(cap: Cap) {
  if (cap.kind === "free") return "Free";
  const strict = "strict" in cap && cap.strict ? " · strict" : "";
  if (cap.kind === "zero") return `$0${strict}`;
  if (cap.kind === "minutes") return `${n(cap.minutes)} min${strict}`;
  if (cap.kind === "percent") return `${cap.percent}% of min${strict}`;
  if (cap.kind === "usd") return `$${cap.usd.toLocaleString("en-US")}${cap.once ? " total" : ""}`;
  return "Unlimited";
}

function CapCell({
  step,
  tidyMachines,
  editable,
  account,
  limits,
  free,
  spend,
  onChange,
  onResetSpend,
  onResetDay,
}: {
  step: RunnerStep;
  tidyMachines?: Machine[] | null;
  editable: boolean;
  account: AccountUsage | null;
  limits: LimitAvailability;
  free: FreeMinutes | null;
  spend: ProviderSpend | null;
  onChange: (step: RunnerStep) => void;
  onResetSpend: () => Promise<unknown>;
  onResetDay: (day: number) => Promise<unknown>;
}) {
  const cap = capOf(step);
  const shown = TIDY
    ? tidyOf(step, account, tidyMachines ?? null, free, spend).limit
    : capLabel(cap);
  const text = (
    <span className="px-1.5 text-[13px] text-muted-foreground tabular-nums">{shown}</span>
  );
  if (step.key === "machine") return text;
  const options = capOptions(step, account, limits, free);
  if (!editable || (!options.zero.allowed && !options.usd)) return text;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex min-h-7 max-w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-[13px] wrap-anywhere text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {shown}
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-60" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3">
        <CapMenu
          step={step}
          cap={cap}
          options={options}
          total={spend ? (spend.totals[step.key as HostedProviderId] ?? 0) : null}
          onPick={(next) => onChange(withCap(step, next))}
          onResetSpend={onResetSpend}
        />
        {spend && hasSpendLimit(step.key) && !(cap.kind === "usd" && cap.once) && (
          <ResetDay
            label={RUNNER_LABELS[step.key]}
            day={spend.resetDays?.[step.key as HostedProviderId] ?? DEFAULT_RESET_DAY}
            own={spend.reportedDays?.[step.key as HostedProviderId]}
            reported={
              cap.kind !== "usd" && counted(free) && free.resetReported ? free.resetsAt : null
            }
            onSet={onResetDay}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}

type CapOptions = {
  /** Whether $0, stopping at the included or free minutes, can be set, or why not. */
  zero: { allowed: true } | { allowed: false; blocked: string | null; setUp: SetUp | null };
  /** Whether a dollar amount can be set. */
  usd: boolean;
  /** The minutes $0 stops at, when known. */
  included: number | null;
  /** The free minutes can't be read, so a dollar cap counts them like any other minute. */
  unread: boolean;
  /** "included" for GitHub's plan minutes, "free" for a provider's free tier. */
  noun: "included" | "free" | null;
};
/** Where to set it up: GitHub settings, or the provider page's Connection panel. */
type SetUp = "/settings/github" | "connection";

function capOptions(
  step: HostedStep | Extract<RunnerStep, { key: "github" }>,
  account: AccountUsage | null,
  limits: LimitAvailability,
  free: FreeMinutes | null,
): CapOptions {
  if (step.key === "github")
    return {
      zero: limits.allowed
        ? { allowed: true }
        : {
            allowed: false,
            blocked: limits.blocked,
            setUp: limits.fixable ? "/settings/github" : null,
          },
      usd: true,
      included: account && hasQuota(account) ? account.quotaMinutes! : null,
      unread: false,
      noun: "included",
    };
  if (isFreeMinutesProvider(step.key)) {
    const label = RUNNER_LABELS[step.key];
    const none = noFreeMinutes(free);
    const connected = free && free.reason !== "not_connected";
    return {
      zero: none
        ? { allowed: false, blocked: null, setUp: null }
        : connected || isMinutesCap(capOf(step))
          ? { allowed: true }
          : {
              allowed: false,
              blocked: free
                ? `Connect ${label} to count its free minutes.`
                : `${label}'s free minutes couldn't be read.`,
              setUp: free ? "connection" : null,
            },
      usd: hasSpendLimit(step.key),
      included: none ? null : (free?.quotaMinutes ?? FREE_MINUTES[step.key]),
      unread: !none && minutesLeftOut(step.key, free) === 0,
      noun: none ? null : "free",
    };
  }
  return {
    zero: { allowed: false, blocked: null, setUp: null },
    usd: hasSpendLimit(step.key),
    included: null,
    unread: false,
    noun: null,
  };
}

const PRESETS = [10, 50, 100];
// The API's own limit, for when the included minutes aren't known.
const MAX_LIMIT_MINUTES = 1_000_000;

type CapUnit = "minutes" | "usd";
const UNIT_NAMES: Record<CapUnit, string> = { minutes: "Minutes", usd: "Dollars" };

/**
 * The cap menu: an amount a month, in dollars or in the included or free minutes, with presets and
 * no cap. A dollar amount counts what's spent past those minutes, and can be a one-time limit
 * instead, which can be started over at $0 here.
 */
function CapMenu({
  step,
  cap,
  options,
  total,
  onPick,
  onResetSpend,
}: {
  step: RunnerStep;
  cap: Cap;
  options: CapOptions;
  total: number | null;
  onPick: (cap: Cap) => void;
  onResetSpend: () => Promise<unknown>;
}) {
  const label = RUNNER_LABELS[step.key];
  const { included } = options;
  const once = cap.kind === "usd" && cap.once === true;
  // GitHub-hosted spend is its monthly bill, so it has no one-time limit. Nor does a provider with
  // monthly free minutes: a total that spans months can't leave them out.
  const canOnce = once || (options.usd && step.key !== "github" && included === null);
  // A minutes limit can be strict: no count, no jobs.
  const minutesCap = isMinutesCap(cap);
  const strict = (minutesCap && cap.strict) || undefined;
  const zeroCap: Cap = { kind: "zero", strict };
  const usdCap = (amount: number, oneTime = once): Cap => ({
    kind: "usd",
    usd: amount,
    once: oneTime || undefined,
    pastFree: (!oneTime && options.noun === "free") || undefined,
  });
  const countsFree = cap.kind === "usd" && options.noun === "free" && !once && !cap.pastFree;
  const units: CapUnit[] = [
    ...((options.zero.allowed && included !== null) || cap.kind === "minutes"
      ? (["minutes"] as const)
      : []),
    ...(options.usd ? (["usd"] as const) : []),
  ];
  const [unit, setUnit] = useState<CapUnit>(
    units.length === 1
      ? units[0]!
      : cap.kind === "minutes" || cap.kind === "percent"
        ? "minutes"
        : "usd",
  );
  const inMinutes = unit === "minutes";
  // The cap as an amount in a unit, blank when it's set in the other one.
  const amountIn = (of: CapUnit) => {
    if (of === "minutes")
      return cap.kind === "minutes"
        ? String(cap.minutes)
        : cap.kind === "zero"
          ? String(included ?? "")
          : "";
    return cap.kind === "usd" ? String(cap.usd) : cap.kind === "zero" ? "0" : "";
  };
  const [text, setText] = useState(() => amountIn(unit));
  const pastIncluded = inMinutes && included !== null && Number.parseInt(text, 10) > included;
  function typed(raw: string) {
    setText(raw);
    const value = Number.parseInt(raw, 10);
    if (Number.isNaN(value)) return;
    if (inMinutes) {
      if (value >= 1)
        onPick({
          kind: "minutes",
          minutes: Math.min(included ?? MAX_LIMIT_MINUTES, value),
          strict,
        });
    } else if (value === 0 && options.zero.allowed) onPick(zeroCap);
    else if (value >= 1 && options.usd) onPick(usdCap(Math.min(100_000, value)));
  }
  function switchTo(next: CapUnit) {
    setUnit(next);
    setText(amountIn(next));
  }
  // Each preset with the amount it puts in the field. A saved percentage shows until it's replaced.
  const presets: { label: string; on: boolean; text: string; cap: Cap }[] = [];
  if (inMinutes && included !== null) {
    const half = Math.round(included / 2);
    const minutes = cap.kind === "minutes" ? cap.minutes : cap.kind === "zero" ? included : null;
    presets.push(
      {
        label: n(half),
        on: minutes === half,
        text: String(half),
        cap: { kind: "minutes", minutes: half, strict },
      },
      {
        label: `All ${n(included)}`,
        on: minutes === included,
        text: String(included),
        cap: zeroCap,
      },
    );
  }
  if (!inMinutes && options.zero.allowed)
    presets.push({ label: "$0", on: cap.kind === "zero", text: "0", cap: zeroCap });
  if (cap.kind === "percent") presets.push({ label: capLabel(cap), on: true, text: "", cap });
  if (!inMinutes && options.usd)
    presets.push(
      ...PRESETS.map((usd) => ({
        label: `$${usd}`,
        on: cap.kind === "usd" && cap.usd === usd,
        text: String(usd),
        cap: usdCap(usd),
      })),
    );
  presets.push({ label: "No cap", on: cap.kind === "none", text: "", cap: { kind: "none" } });
  return (
    <div className="grid gap-3 text-[13px]">
      <div className="grid gap-0.5">
        <span className="text-sm font-medium">{label} cap</span>
        {included !== null && (
          <span className="text-xs text-muted-foreground">
            {inMinutes
              ? `Stops within the ${n(included)} ${options.noun} min`
              : once || options.unread
                ? `Counts the ${options.noun} min too${once ? "" : ` until ${label}'s account can be read`}`
                : countsFree
                  ? `Counts the ${n(included)} free min too. A new amount counts after them.`
                  : `Counts spend after ${n(included)} ${options.noun} min`}
          </span>
        )}
      </div>
      {units.length > 1 && (
        <div
          role="radiogroup"
          aria-label={`${label} cap unit`}
          className="grid grid-cols-2 rounded-md border p-0.5"
        >
          {units.map((each) => (
            <button
              key={each}
              type="button"
              role="radio"
              aria-checked={unit === each}
              onClick={() => switchTo(each)}
              className={cn(
                "rounded px-2 py-0.5 text-xs",
                unit === each
                  ? "bg-foreground/[0.07] text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {UNIT_NAMES[each]}
            </button>
          ))}
        </div>
      )}
      <label className="flex items-center gap-2">
        <span className="flex h-6 w-24 items-center gap-1 rounded-md border bg-background px-2 text-xs focus-within:border-ring">
          {!inMinutes && <span className="text-muted-foreground">$</span>}
          <input
            type="number"
            inputMode="numeric"
            min={!inMinutes && options.zero.allowed ? 0 : 1}
            max={inMinutes ? (included ?? MAX_LIMIT_MINUTES) : 100_000}
            value={text}
            placeholder="None"
            aria-label={`${label} cap, ${inMinutes ? "minutes a month" : `dollars ${once ? "in total" : "a month"}`}`}
            onChange={(event) => typed(event.target.value)}
            className="w-full bg-transparent tabular-nums [appearance:textfield] focus-visible:outline-none [&::-webkit-inner-spin-button]:appearance-none"
          />
        </span>
        <span className="text-xs text-muted-foreground">
          {inMinutes ? "min a month" : once ? "in total" : "a month"}
        </span>
      </label>
      {pastIncluded && (
        <span className="text-xs text-muted-foreground">
          Capped at {n(included)} min.
          {options.usd && ` To use ${label} past its ${options.noun} minutes, set dollars.`}
        </span>
      )}
      {canOnce && !inMinutes && (
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            className="size-3.5 accent-[var(--color-go)]"
            checked={once}
            disabled={cap.kind !== "usd"}
            onChange={(event) =>
              cap.kind === "usd" && onPick(usdCap(cap.usd, event.target.checked))
            }
          />
          One-time limit, never resets by itself
        </label>
      )}
      <div role="radiogroup" aria-label={`${label} cap`} className="flex flex-wrap gap-1.5">
        {presets.map((preset) => (
          <button
            key={preset.label}
            type="button"
            role="radio"
            aria-checked={preset.on}
            onClick={() => {
              setText(preset.text);
              onPick(preset.cap);
            }}
            className={cn(
              "rounded-md border px-2 py-0.5 text-xs",
              preset.on
                ? "border-go-edge bg-go-soft text-go"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {preset.label}
          </button>
        ))}
      </div>
      {minutesCap && (
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            className="size-3.5 accent-[var(--color-go)]"
            checked={strict}
            onChange={(event) => onPick({ ...cap, strict: event.target.checked || undefined })}
          />
          Skip {label} while its usage can't be read
        </label>
      )}
      {once && <SpendReset spent={total} onReset={onResetSpend} />}
      {!options.zero.allowed && options.zero.blocked ? (
        <span className="text-xs text-muted-foreground">
          {options.zero.blocked}{" "}
          {options.zero.setUp === "connection" ? (
            <Link
              to="/providers/$provider"
              params={{ provider: step.key }}
              search={{ view: "connection" }}
              className="text-go hover:text-go-hover"
            >
              Set up
            </Link>
          ) : (
            options.zero.setUp && (
              <Link to={options.zero.setUp} className="text-go hover:text-go-hover">
                Set up
              </Link>
            )
          )}
        </span>
      ) : null}
    </div>
  );
}

/** How a change that's saved as soon as it's made is going, and a way to make one. */
function useSave() {
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const save = async (change: () => Promise<unknown>) => {
    setState("busy");
    try {
      await change();
      setState("idle");
    } catch {
      setState("failed");
    }
  };
  return [state, save] as const;
}

const DAYS = Array.from({ length: 31 }, (_, i) => i + 1);
const ORDINALS = new Intl.PluralRules("en-US", { type: "ordinal" });
const SUFFIXES: Partial<Record<Intl.LDMLPluralRule, string>> = { one: "st", two: "nd", few: "rd" };
const ordinal = (n: number) => `${n}${SUFFIXES[ORDINALS.select(n)] ?? "th"}`;

/**
 * The day of the month a provider's free minutes and spend start over, saved as soon as it's picked
 * since every step and order shares it, or the date the provider itself reports for its free minutes.
 */
function ResetDay({
  label,
  day,
  own,
  reported,
  onSet,
}: {
  label: string;
  day: number;
  /** The day the provider says its month starts on, followed until someone picks another. */
  own: number | undefined;
  /** When the provider says its free minutes reset (ISO), which no day set here changes. */
  reported: string | null;
  onSet: (day: number) => Promise<unknown>;
}) {
  const [state, save] = useSave();
  if (reported)
    return (
      <p className="mt-3 border-t pt-2 text-xs text-muted-foreground">
        Resets {utcShortDate(reported)}, as {label} reports it.
      </p>
    );
  return (
    <div className="mt-3 grid gap-1 border-t pt-2 text-xs text-muted-foreground">
      <div className="flex items-center gap-1.5">
        Resets on the
        <Select
          value={String(day)}
          disabled={state === "busy"}
          onValueChange={(value) => void save(() => onSet(Number(value)))}
        >
          <SelectTrigger
            aria-label={`Day of the month ${label} resets`}
            className="gap-1 px-2 py-0 text-xs text-foreground data-[size=default]:h-6"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="max-h-60">
            {DAYS.map((each) => (
              <SelectItem key={each} value={String(each)} className="text-xs">
                {ordinal(each)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        of each month
      </div>
      {state === "failed" ? (
        <span className="text-destructive">Couldn't save the day. Try again.</span>
      ) : (
        <span>
          Next reset {utcShortDate(nextReset(Date.now(), day))} (UTC)
          {own === day && `, as ${label} reports it`}. Applies to every {label} step.
          {own && own !== day && ` Pick the ${ordinal(own)} to follow ${label}'s own date.`}
        </span>
      )}
    </div>
  );
}

/** A one-time limit's spend so far, and a button that starts it over at $0. */
function SpendReset({ spent, onReset }: { spent: number | null; onReset: () => Promise<unknown> }) {
  const [state, save] = useSave();
  return (
    <div className="flex items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
      <span>
        {state === "failed"
          ? "Couldn't reset. Try again."
          : spent === null
            ? "Spent so far: —"
            : `Spent so far: ${usd(spent)}`}
      </span>
      <Button
        size="xs"
        variant="outline"
        disabled={state === "busy" || spent === 0}
        onClick={() => save(onReset)}
      >
        Reset to $0
      </Button>
    </div>
  );
}

/**
 * The minutes from jobs that ask for a provider by name, so no relay sends them and no cap holds them
 * back: hovering the step's minutes names the busiest of those jobs.
 */
function DirectHover({ direct, children }: { direct: DirectMinutes; children: ReactNode }) {
  return (
    <HoverCard openDelay={150}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          className="cursor-default underline decoration-dotted underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
        >
          {children}
        </button>
      </HoverCardTrigger>
      <HoverCardContent className="w-80 text-xs">
        <TipHead title={`${n(direct.minutes)} min skipped the router`} />
        <TipNote>
          These jobs ask for this provider by name in runs-on, so caps don't hold them. Route them
          to keep them under the cap.
        </TipNote>
        <div className="mt-2 grid gap-1">
          {direct.jobs.map((job) => (
            <TipRow
              key={`${job.repository}:${job.workflow}:${job.job}`}
              label={[job.repository, job.workflow, job.job].filter(Boolean).join(" › ")}
              value={`${n(job.minutes)} min`}
            />
          ))}
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

/** Why a limited step can't count its provider's free minutes right now, if it can't. */
function freeMinutesWarning(
  provider: FreeMinutesProvider,
  free: FreeMinutes | null,
  strict: boolean,
): { text: string; setUp: string | null } | null {
  const label = RUNNER_LABELS[provider];
  // A strict limit passes jobs on while there's no count; any other lets them through.
  const every = strict ? `the strict cap skips ${label}` : `${label} takes every job`;
  if (!free) return { text: `${label}'s free minutes couldn't be read.`, setUp: null };
  switch (free.reason) {
    case null:
      return null;
    case "not_connected":
      return {
        text: `${label} isn't connected, so its free minutes aren't counted and ${every}.`,
        setUp: `Connect ${label}`,
      };
    case "not_synced":
      return {
        text: `The first ${label} sync runs within the hour, so ${every} until then.`,
        setUp: null,
      };
    case "token_rejected":
      return {
        text: `${label} stopped accepting the token, so its free minutes aren't counted and ${every}.`,
        setUp: "Paste a new one",
      };
    case "sync_failed":
      return {
        text: `The last ${label} sync failed, so these minutes may be behind.`,
        setUp: "See the connection",
      };
    case "read_failed":
      return {
        text: `${label}'s account couldn't be read just now, so ${every} until it can be.`,
        setUp: null,
      };
    case "no_free_minutes": {
      const credit =
        free.balanceUsd != null && free.balanceUsd > 0
          ? ` bills from its ${usd(free.balanceUsd)} of credit, so there are no free minutes to track.`
          : " has no free minutes to track.";
      return {
        text: `${planName(provider, free)}${credit}${strict ? ` The strict cap skips ${label}.` : ""} Set a monthly spend cap to cap ${label}'s usage here.`,
        setUp: null,
      };
    }
  }
}

/** A step whose provider stopped accepting its token, whether or not the step has a limit. */
function rejectedTokenWarning(key: RunnerKey): { text: string; setUp: string } {
  const label = RUNNER_LABELS[key];
  const billing = isBillingProvider(key) ? BILLING_PROVIDERS[key] : null;
  const lost = billing?.oneJobWithoutKey
    ? "so it gets one job at a time."
    : key === "boat"
      ? "so public repos' jobs skip it."
      : billing?.limitsOnly
        ? `so its limits aren't read and the Router can't tell when ${label} runs out.`
        : isFreeMinutesProvider(key)
          ? "so its free minutes aren't counted."
          : "so its usage isn't read.";
  return { text: `${label} stopped accepting the token, ${lost}`, setUp: "Reconnect" };
}

/** "Groundbox's sponsored plan", or "Groundbox's plan" when the plan wasn't given. */
function planName(provider: FreeMinutesProvider, free: FreeMinutes | null) {
  const plan = free?.plan?.trim();
  return `${RUNNER_LABELS[provider]}'s ${plan ? `${plan} ` : ""}plan`;
}

// Says that jobs keep waiting on a step, and offers a running limit once a later step can take them.
function WaitingNote({
  waiting,
  plan,
  editable,
  onLimit,
}: {
  waiting: { jobs: number; next: boolean };
  plan: RunningMax | null;
  editable: boolean;
  onLimit: () => void;
}) {
  const waited = `${waiting.jobs.toLocaleString("en-US")} jobs waited over 10 minutes here in the last 7 days.`;
  if (!waiting.next)
    return (
      <p>
        {waited} Add a runner below this one, then set a running limit here to send new jobs there
        when this one is full.
      </p>
    );
  const limit = plan && runningText(plan.limit, plan.unit);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <p className="min-w-0 flex-[1_1_16rem]">
        {waited} {limit && `Your plan runs ${limit} at once. `}With a running limit, new jobs go to
        the next step when this one is full.
      </p>
      {editable && (
        <Button size="xs" variant="outline" onClick={onLimit}>
          {limit ? `Limit to ${limit}` : "Set a limit"}
        </Button>
      )}
    </div>
  );
}
