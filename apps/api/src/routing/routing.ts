// Routing a job to a machine, kept free of Durable Object APIs so it can be tested on its own.
//
// 1. A `runs-on: relayrunner` pick job is claimed by a PickRunner, which asks the workspace's
//    Router where the job's run should go. The Router walks the workspace's runner order
//    (decideRoute). A machine step records a route and answers its one-time label
//    `rr-<route id>`; a github or hosted provider step answers the job's own label for it.
//    When nothing fits, the pick fails the relay job with the reason.
// 2. The workflow's next job runs on that label, so GitHub queues it as `runs-on: rr-<route id>`.
// 3. The `queued` webhook for that job claims the route (same repo, same run) and the machine's
//    MachineLink mints a JIT runner on the label and sends the machine a `run` message.

import { routeIdFromLabels, usesRelayRunner } from "./labels.ts";
import {
  type HostedProviderId,
  isProviderLabel,
  SHAPE_ARCHES,
  SHAPE_OSES,
  type ShapePlatform,
  SKIPS_PERSONAL_ACCOUNTS,
  SKIPS_PUBLIC_REPOS,
  sellsPlatform,
} from "@relayrunner/providers";
import {
  BALANCE_KEY,
  isLeaseProvider,
  isSandboxProvider,
  sandboxCpus,
  type SandboxProviderId,
} from "@relayrunner/providers/sandbox";
import {
  type SpendLimit,
  AUTO,
  ROUTER_INPUT,
  byRunnerKey,
  noSizeText,
  notProviderLabelText,
  personalAccountText,
  publicRepoText,
  BATCH_RELAY_TEXT,
  GITHUB_REFUSED_TEXT,
  providerSpendLimitText,
  methodDisabledText,
  RUNNER_KEYS,
  RUNNER_LABELS,
  type RelayInputs,
  hasShape,
  type RelayShape,
  type RetryRunner,
  type RunnerKey,
  type RunnerOrder,
  type RunnerStep,
  type FreeMinutesProvider,
  MACHINE_RUNNER_NOUNS,
  maxRunningOf,
  type RunningMax,
  maxWaitOf,
  queuesJobs,
  type MachineRunners,
} from "@relayrunner/runner-order";
import {
  type RouteWalk,
  type FullMachine,
  type GithubActor,
  type MachineSharing,
  type MachineUnhealthy,
  type NotSharedMachine,
  accessText,
  backedUpText,
  type Backlog,
  providerFullText,
  runningLimitText,
  fullText,
  heldText,
  minutesText,
  minutesUnknownText,
  MOVE_REASONS,
  notSharedText,
  type MoveReason,
  type ProviderAccess,
  type ProviderHeld,
  spendText,
  startLimitText,
  turnedOffText,
  unhealthyMachinesText,
  usageLimitText,
  type GitHubBudget,
  githubBudgetText,
  type SkipReason,
  type UsageOver,
} from "@relayrunner/activity";
import { type CatalogProvider, stepMethod } from "@relayrunner/providers/catalog";
import type { NoRoom } from "./running-limits.ts";
import { type RefusedWindow, freeOnGitHub } from "./github-refusals.ts";
import {
  minutesCheck,
  type MinutesSkip,
  type MinutesUnknown,
  type MinutesUsage,
} from "./minutes-rule.ts";
import { context, dictionary, scalar } from "./pipeline-context.ts";
import type { AccountUsage } from "@relayrunner/api-types";

// How long a picked machine is held for its route's job before the hold lapses. The job is
// normally queued seconds after the pick finishes.
export const ROUTE_HOLD_MS = 10 * 60_000;
// How long a route is kept at all, so a redelivered webhook still finds it.
export const ROUTE_TTL_MS = 24 * 60 * 60_000;

export interface Route {
  id: string;
  machineId: string;
  machineName: string;
  installationId: number;
  // owner/name, and GitHub's repository id.
  repo: string;
  repositoryId: number;
  runId: number;
  createdAt: number;
  // reserved: answered by a pick, waiting for its job's `queued` webhook.
  // dispatched: the job was claimed and handed to the machine.
  // done: the machine reported the job started (its own status says busy from then on), or the
  // runner failed.
  state: "reserved" | "dispatched" | "done";
  // The job that claimed the route. Only that job can claim it again (a redelivery).
  jobId?: number;
  // Set when the route chose a runner added from GitHub: the label the pick answered, which the
  // runner carries for good. Unset for connected machines, whose route answers `rr-<route id>`.
  routingLabel?: string;
  // Where on the machine the job was routed: the OS of that place, and whether it is the
  // machine's VM, not the machine itself (runsIsolated). The machine may have reconnected as
  // something else by the time the job is sent, so MachineLink checks both again (placeNow).
  // `os` is unset for a runner added from GitHub and for routes older than it.
  os?: string;
  isolated?: boolean;
  // Set when "Re-run failed jobs" routed the route again (Router.reroute): the attempt it was
  // routed for. Unset means the attempt of the pick that made it.
  runAttempt?: number;
}

export function newRouteId() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether the labels ask for a self-hosted runner by name: a `self-hosted` label, a pick
 * (`runs-on: relayrunner`) or a route to a machine.
 */
export function asksForSelfHosted(labels: string[]) {
  return (
    labels.some((label) => label.toLowerCase() === "self-hosted") ||
    usesRelayRunner(labels) ||
    routeIdFromLabels(labels) !== null
  );
}

/** Whether a route still keeps its machine from being picked for another job. */
export function holdsMachine(route: Route, now: number) {
  return route.state !== "done" && now - route.createdAt < ROUTE_HOLD_MS;
}

// A connected machine is in every workspace its owner belongs to, and each workspace has its own
// Router, so the routes that hold a machine are also kept on the machine itself (its MachineLink),
// one hold per route. While a route's hold stands, it takes one of the machine's slots; another
// workspace's pick that finds every slot taken tries its next candidate.
export interface MachineHold {
  routeId: string;
  // The workspace whose Router made the route.
  workspaceId: string;
  // When the hold lapses if the machine never reports the job: ROUTE_HOLD_MS after the pick.
  until: number;
}

/**
 * The hold a route takes on a machine, or null when the machine has no free slot: its other
 * unexpired holds plus the jobs it reports running already fill its slots. Taking it again for a
 * route that still holds the machine renews it.
 */
export function takeHold(
  holds: MachineHold[],
  want: { routeId: string; workspaceId: string },
  capacity: { slots: number; running: number },
  now: number,
): MachineHold | null {
  const live = holds.filter((hold) => now < hold.until);
  const renews = live.some((hold) => hold.routeId === want.routeId);
  if (!renews && live.length + capacity.running >= capacity.slots) return null;
  return { ...want, until: now + ROUTE_HOLD_MS };
}

export interface Candidate {
  id: string;
  name: string;
  online: boolean;
  state: "idle" | "busy" | null;
  // How many jobs it runs at once, and how many it reports running. Left out (a runner added from
  // GitHub) means one slot, in use while busy.
  slots?: number;
  running?: number;
  // The machine's runner labels (machineLabels).
  labels: string[];
  // Its VM's labels, when it also runs jobs in one (isolatedLabels).
  isolatedLabels?: string[];
  // The CPUs a job gets on it and in its VM (machineCpus), null or left out when unknown.
  cpus?: number | null;
  isolatedCpus?: number | null;
  // Paused machines stay connected but never take a new job.
  paused?: boolean;
  // Whose jobs it takes, and its owner's GitHub account id (null when the owner is gone or never
  // signed in with GitHub). Left out means `anyone`, as before sharing existed.
  sharing?: MachineSharing;
  ownerGithubId?: number | null;
}

// Who started a job: the run (`github.actor`) and this attempt (`github.triggering_actor`), and
// which attempt it is (`github.run_attempt`; left out means the run's first).
export interface JobStarters {
  startedBy: GithubActor | null;
  triggeredBy: GithubActor | null;
  runAttempt?: number;
}

/**
 * Whether a machine's sharing lets it take a job. `anyone` takes every job. `only_me` takes a job
 * from a run its owner started, matched by GitHub account id: the first attempt only when its owner
 * started that attempt too, and any re-run of it, whoever re-ran it (a re-run runs the commit and
 * workflow the owner started, so it can't change the code; an automatic retry is one too). A bot,
 * a schedule, a non-member, a run someone else started or a missing id never matches.
 */
export function admits(
  machine: { sharing?: MachineSharing; ownerGithubId?: number | null },
  job: JobStarters,
): boolean {
  if ((machine.sharing ?? "anyone") === "anyone") return true;
  const owner = machine.ownerGithubId;
  if (owner == null || job.startedBy?.id !== owner) return false;
  return (job.runAttempt ?? 1) > 1 || job.triggeredBy?.id === owner;
}

/**
 * Whether a machine admitted to a job must first show that its owner can read the job's repo. A
 * machine shared with `anyone` takes other people's jobs, and being in the workspace doesn't mean
 * its owner may read every repo the workspace's installations see: without this, a member could
 * receive a repo's code and secrets by sharing their machine. A job its owner started (run and
 * attempt) needs no check, and neither does `only_me`, which only takes jobs of runs its owner
 * started.
 */
export function needsOwnerAccess(
  machine: { sharing?: MachineSharing; ownerGithubId?: number | null },
  job: JobStarters,
): boolean {
  if ((machine.sharing ?? "anyone") !== "anyone") return false;
  const owner = machine.ownerGithubId;
  return owner == null || job.startedBy?.id !== owner || job.triggeredBy?.id !== owner;
}

/** The GitHub id of whoever started this attempt, whose own machines a pick tries first. */
export function starterId(job: JobStarters): number | null {
  return job.triggeredBy?.id ?? job.startedBy?.id ?? null;
}

// GitHub's default self-hosted runner labels, so a job's `runs-on` list can be copied into the
// relay's `machine` input as-is.
const OS_LABELS: Record<string, string> = { linux: "Linux", macos: "macOS", windows: "Windows" };
const ARCH_LABELS: Record<string, string> = { x64: "X64", arm64: "ARM64", arm: "ARM" };

/** A machine's labels from its stored os and arch: `self-hosted`, then OS and arch when known. */
export function machineLabels(machine: { os: string | null; arch: string | null }): string[] {
  const labels = ["self-hosted"];
  const os = machine.os ? OS_LABELS[machine.os] : undefined;
  const arch = machine.arch ? ARCH_LABELS[machine.arch] : undefined;
  if (os) labels.push(os);
  if (arch) labels.push(arch);
  return labels;
}

/** The labels of a machine's VM, its second place for jobs, or undefined when it has none. */
export function isolatedLabels(machine: {
  isolatedOs: string | null;
  isolatedArch: string | null;
}) {
  if (!machine.isolatedOs) return undefined;
  return machineLabels({ os: machine.isolatedOs, arch: machine.isolatedArch });
}

/** A relay input's labels: comma-separated, trimmed, empties dropped. */
export function parseLabels(input: unknown): string[] {
  if (typeof input !== "string") return [];
  return input
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
}

/** Whether a machine has every wanted label, ignoring case as GitHub does. */
export function hasLabels(machine: string[], wanted: string[]) {
  const have = new Set(machine.map((label) => label.toLowerCase()));
  return wanted.every((label) => have.has(label.toLowerCase()));
}

// A machine's places for jobs, with the CPUs a job gets in each: the machine's cores, or its VM's
// size. Null or left out when unknown (an older CLI, a runner added from GitHub).
type Places = {
  labels: string[];
  isolatedLabels?: string[];
  cpus?: number | null;
  isolatedCpus?: number | null;
};

/** What a job wants of a machine: every label, and at least `cpus` CPUs when its relay says. */
export interface MachineWant {
  labels: string[];
  cpus?: number;
}

/** A job's machine labels, or labels plus CPUs, as a MachineWant. */
export const wantOf = (wanted: string[] | MachineWant): MachineWant =>
  Array.isArray(wanted) ? { labels: wanted } : wanted;

/** What a picked job wants of a machine: its `machine` labels and its relay's `cpus`. */
export const machineWant = (job: { machine: string[]; cpus?: number }): MachineWant => ({
  labels: job.machine,
  ...(job.cpus !== undefined && { cpus: job.cpus }),
});

// Unknown CPUs count as enough: the job may run slower, but it runs.
const enoughCpus = (have: number | null | undefined, cpus: number | undefined) =>
  cpus === undefined || have == null || have >= cpus;

function hostFits(machine: Places, wanted: MachineWant) {
  return hasLabels(machine.labels, wanted.labels) && enoughCpus(machine.cpus, wanted.cpus);
}

function vmFits(machine: Places, wanted: MachineWant) {
  return (
    machine.isolatedLabels !== undefined &&
    hasLabels(machine.isolatedLabels, wanted.labels) &&
    enoughCpus(machine.isolatedCpus, wanted.cpus)
  );
}

/**
 * Whether a job's wanted labels (and CPUs) fit one of a machine's places: the machine itself or
 * its VM.
 */
export function fits(machine: Places, wanted: string[] | MachineWant) {
  const want = wantOf(wanted);
  return hostFits(machine, want) || vmFits(machine, want);
}

/**
 * Whether a job a machine fits runs in its VM. When only one place fits, that one. When both do
 * (the job asked only for `self-hosted` or the arch), the job's GitHub fallback says what it was
 * written for: `ubuntu-*` means Linux, so the VM; anything else, the machine.
 */
export function runsIsolated(machine: Places, wanted: string[] | MachineWant, fallback: string[]) {
  const want = wantOf(wanted);
  if (!vmFits(machine, want)) return false;
  if (!hostFits(machine, want)) return true;
  return fallback.some((label) => /^ubuntu/i.test(label));
}

/**
 * The CPUs a job gets in each of a machine's places, from its stored hello: on the machine itself
 * its cores, unless it runs every job in a VM of its own OS; in its VM, the VM's size.
 */
export function machineCpus(machine: {
  cpuCores: number | null;
  vmCpus: number | null;
  isolatedOs: string | null;
}): { cpus: number | null; isolatedCpus?: number | null } {
  if (machine.isolatedOs) return { cpus: machine.cpuCores, isolatedCpus: machine.vmCpus };
  return { cpus: machine.vmCpus ?? machine.cpuCores };
}

/**
 * Where a machine, as it is connected now, runs a route's job: on itself ("host"), in its VM
 * ("vm"), or nowhere (null) when it no longer has the place the job was routed to. A job routed to
 * a VM never runs on the machine itself. A job routed to the machine itself may run in a VM that
 * now has that OS (a Mac that was all VM and reconnected offering both).
 */
export function placeNow(
  route: Pick<Route, "os" | "isolated">,
  hello: { os: string; isolated?: { os: string } },
): "host" | "vm" | null {
  if (route.isolated) return hello.isolated && hello.isolated.os === route.os ? "vm" : null;
  if (route.os === undefined || route.os === hello.os) return "host";
  return hello.isolated?.os === route.os ? "vm" : null;
}

/** When each machine was last picked: the newest route per machine. */
export function lastPicked(routes: Route[]): Map<string, number> {
  const picked = new Map<string, number>();
  for (const route of routes) {
    const previous = picked.get(route.machineId);
    if (previous === undefined || route.createdAt > previous)
      picked.set(route.machineId, route.createdAt);
  }
  return picked;
}

// How many of a machine's routes a Router holds, by machine id. Routes held for a machine count
// against its slots until the job starts and the machine counts it as running instead.
export type HeldSlots = ReadonlyMap<string, number>;

/** Routes still holding their machine (holdsMachine), counted per machine. */
export function heldSlots(routes: Route[], now: number): Map<string, number> {
  const held = new Map<string, number>();
  for (const route of routes)
    if (holdsMachine(route, now)) held.set(route.machineId, (held.get(route.machineId) ?? 0) + 1);
  return held;
}

/** Slots in use: jobs running plus routes held, out of its slots. Offline counts as none free. */
function slotsInUse(machine: Candidate, held: number) {
  const slots = machine.slots ?? 1;
  const running = machine.running ?? (machine.state === "busy" ? 1 : 0);
  return { slots, used: machine.online ? running + held : slots };
}

/** Whether an online machine has a slot no running job or held route takes. */
export function hasFreeSlot(machine: Candidate, held: HeldSlots) {
  const { slots, used } = slotsInUse(machine, held.get(machine.id) ?? 0);
  return machine.online && used < slots;
}

// Stable order breaks ties. A re-run prefers its previous machine, a retry on
// another runner tries its failed machine last, and owners go before other members.
export function machineChoices<C extends Candidate>(
  ready: C[],
  held: HeldSlots,
  picked: Map<string, number>,
  starters: JobStarters,
  { prefer, avoid }: { prefer?: string | null; avoid?: string | null } = {},
): C[] {
  const starter = starterId(starters);
  const rank = (machine: C) => {
    if (machine.id === prefer) return 0;
    if (machine.id === avoid) return 3;
    return starter !== null && machine.ownerGithubId === starter ? 1 : 2;
  };
  const last = (machine: C) => picked.get(machine.id) ?? -1;
  return ready
    .filter((machine) => hasFreeSlot(machine, held))
    .sort((a, b) => rank(a) - rank(b) || last(a) - last(b));
}

// A machine shared by workspaces can fill up between reading its status and taking
// a hold. Count it as full here and try the next machine, once each.
export async function chooseAndHold<M extends { id: string }>(
  choices: M[],
  held: Map<string, number>,
  hold: (machine: M) => Promise<boolean>,
): Promise<M | null> {
  for (const machine of choices) {
    if (await hold(machine)) return machine;
    held.set(machine.id, Infinity);
  }
  return null;
}

/** The online, unpaused machines that fit the job (labels and sharing). */
export function readyMachines<C extends Candidate>(
  candidates: C[],
  wanted: string[] | MachineWant = [],
  starters: JobStarters = { startedBy: null, triggeredBy: null },
): C[] {
  return candidates.filter(
    (machine) =>
      machine.online && !machine.paused && fits(machine, wanted) && admits(machine, starters),
  );
}

/** Slots in use when every eligible machine is full, including refused holds. */
export function fullMachines(fitting: Candidate[], held: HeldSlots): FullMachine[] | null {
  if (fitting.length === 0 || fitting.some((machine) => hasFreeSlot(machine, held))) return null;
  return fitting.map((machine) => {
    const { slots, used } = slotsInUse(machine, held.get(machine.id) ?? 0);
    return { machine: machine.name, running: Math.min(used, slots), slots };
  });
}

/**
 * Of full machines that fit a job, the runner added from GitHub to queue it on, when every one is
 * such a runner: the one with the fewest routes held, then the least recently picked. GitHub then
 * gives it the job once its current one ends. Null when any is a connected machine: the job waits
 * in the Router's line, which only a connected machine's minted runner can take jobs from.
 */
export function queueTarget<C extends Candidate>(
  ready: C[],
  added: (machine: C) => boolean,
  held: HeldSlots,
  picked: Map<string, number>,
): C | null {
  if (ready.length === 0 || !ready.every(added)) return null;
  const rank = (machine: C) =>
    [held.get(machine.id) ?? 0, picked.get(machine.id) ?? -Infinity] as const;
  return ready.reduce((best, machine) => {
    const [heldBy, at] = rank(machine);
    const [bestHeld, bestAt] = rank(best);
    return heldBy < bestHeld || (heldBy === bestHeld && at < bestAt) ? machine : best;
  });
}

/**
 * When every machine with the wanted labels is paused, their names; otherwise empty. A mix of
 * paused and busy or offline machines isn't "paused": unpausing wouldn't be enough on its own.
 */
export function pausedMatches(
  machines: (Places & { name: string; paused?: boolean })[],
  wanted: string[] | MachineWant = [],
): string[] {
  const matching = machines.filter((machine) => fits(machine, wanted));
  if (matching.length === 0 || !matching.every((machine) => machine.paused)) return [];
  return matching.map((machine) => machine.name);
}

export interface PoolMachine {
  name: string;
  labels: string[];
  isolatedLabels?: string[];
  cpus?: number | null;
  isolatedCpus?: number | null;
  paused?: boolean;
  sharing?: MachineSharing;
  ownerGithubId?: number | null;
  // The owner's display name, for Activity.
  ownerName?: string | null;
}

/**
 * Why no machine took a job that some machine's labels fit, when there's one thing to say: no
 * machine with the labels takes this job's starter (`notShared`), or every one that does is paused
 * (`paused`). Null otherwise: they're busy or offline, or none has the labels.
 */
export function unavailableMachines(
  machines: PoolMachine[],
  wanted: string[] | MachineWant,
  starters: JobStarters,
): MachinePick {
  const matching = machines.filter((machine) => fits(machine, wanted));
  if (matching.length === 0) return null;
  const admitted = matching.filter((machine) => admits(machine, starters));
  if (admitted.length === 0)
    return {
      reason: "machine_not_shared",
      notShared: matching.map((machine) => ({
        machine: machine.name,
        owner: machine.ownerName ?? null,
      })),
    };
  const paused = pausedMatches(admitted, wanted);
  return paused.length > 0 ? { reason: "machine_paused", paused } : null;
}

export interface QueuedJob {
  jobId: number;
  repositoryId: number;
  runId: number;
}

/** Whether a queued job may take a route: same repo and run, and not claimed by another job. */
export function canClaim(route: Pick<Route, "repositoryId" | "runId" | "jobId">, job: QueuedJob) {
  if (route.repositoryId !== job.repositoryId || route.runId !== job.runId) return false;
  return route.jobId === undefined || route.jobId === job.jobId;
}

// A re-run job routed again on its old route (Router.reroute).
export interface Rerun extends QueuedJob {
  routeId: string;
  // The re-run's attempt, and the earlier attempt whose pick made the route.
  runAttempt: number;
  pickedAttempt: number;
}

/**
 * Whether a re-run may take a route again: one from its own repo and run that no job of this
 * attempt or a later one holds. A route left from the pick itself counts as the pick's attempt.
 */
export function mayReroute(route: Route | undefined, rerun: Rerun) {
  if (!route) return true;
  if (route.repositoryId !== rerun.repositoryId || route.runId !== rerun.runId) return false;
  if (route.routingLabel) return false;
  return (route.runAttempt ?? rerun.pickedAttempt) < rerun.runAttempt;
}

// What the Router needs from a claimed job: its repo and run from the `github` context, and the
// relay's per-provider inputs from `inputs` (RelayInputs: each provider's labels, empty when the
// relay leaves its input out).
export interface JobContext extends RelayInputs {
  repo: string;
  runId: number;
  // 1 for a run's first attempt. A full re-run picks again under a new attempt.
  runAttempt: number;
  // The workflow's name, or null when missing.
  workflow: string | null;
  // The workflow's file in its repo, such as `.github/workflows/ci.yml`, from
  // `github.workflow_ref` (the caller's, in a reusable workflow), or null when missing.
  workflowPath: string | null;
  // Who started the run (`github.actor`, `github.actor_id`), or null when missing.
  startedBy: GithubActor | null;
  // Who started this attempt (`github.triggering_actor`), which differs from `startedBy` on a
  // re-run by someone else. The context has only the login: the id is the actor's when the logins
  // match, else null until the pick looks it up (resolveTriggeredBy).
  triggeredBy: GithubActor | null;
  // The commit the run is for (`github.sha`), which matches a branch evaluation's pushed commit on
  // a push run. Left out when missing.
  sha?: string;
  // The relay's `os`, `arch` and `cpus` inputs (relayShape), left out when it sets none.
  shape?: RelayShape;
  // The router config the relay asked for with `router` (ROUTER_INPUT), as given, trimmed. Left
  // out when it asks for none. A batch entry's own `router` wins over its relay's.
  router?: string;
  // Whether the run is on the repo's default branch (`github.ref` against the event's
  // `repository.default_branch`). Only such runs change what the Router page shows a job's relay
  // asks for, so a branch that edits it can't. Left out when it isn't, or can't be told.
  onDefaultBranch?: true;
}

/**
 * A relay's `os`, `arch` and `cpus` inputs, ignoring case and blanks. A value the relay can't mean
 * (an OS it doesn't know, `cpus: 0`) is dropped, so the job routes as if it were left out.
 */
export function relayShape(inputs: Map<string, unknown> | null | undefined): RelayShape {
  const text = (key: string) => {
    const value = scalar(inputs?.get(key));
    return typeof value === "string" ? value.trim().toLowerCase() : undefined;
  };
  const rawOs = text("os");
  const rawArch = text("arch");
  const os = SHAPE_OSES.find((value) => value === rawOs);
  const arch = SHAPE_ARCHES.find((value) => value === rawArch);
  const cpus = Number(scalar(inputs?.get("cpus")));
  return {
    ...(os && { os }),
    ...(arch && { arch }),
    ...(Number.isSafeInteger(cpus) && cpus > 0 && cpus <= 1_024 && { cpus }),
  };
}

function relayFields(contextData: unknown, entryInputs?: Map<string, unknown>) {
  const relay = context(contextData, "inputs");
  const inputs = entryInputs ?? relay;
  const shape = relayShape(inputs);
  const router = scalar(entryInputs?.get(ROUTER_INPUT) ?? relay?.get(ROUTER_INPUT));
  return {
    ...byRunnerKey((key) => parseLabels(scalar(inputs?.get(key)))),
    ...(hasShape(shape) && { shape }),
    ...(typeof router === "string" && router.trim() && { router: router.trim() }),
  };
}

// Reads the job message's `contextData` (src/routing/pipeline-context.ts). Returns null when
// `github.repository` or `github.run_id` is missing.
// Missing `inputs` (a relay older than per-provider inputs) reads as no labels. `entryInputs`
// stands in for `inputs` when one entry of a relay's `jobs` routes (src/routing/relay-batch.ts).
export function jobContext(
  contextData: unknown,
  entryInputs?: Map<string, unknown>,
): JobContext | null {
  const github = context(contextData, "github");
  if (!github) return null;
  const repo = scalar(github.get("repository"));
  const runId = Number(scalar(github.get("run_id")));
  if (typeof repo !== "string" || !repo.includes("/") || !Number.isSafeInteger(runId) || runId <= 0)
    return null;
  const runAttempt = Number(scalar(github.get("run_attempt")));
  const workflow = scalar(github.get("workflow"));
  const startedBy = actorOf(scalar(github.get("actor")), scalar(github.get("actor_id")));
  const triggeringLogin = scalar(github.get("triggering_actor"));
  const sha = scalar(github.get("sha"));
  const triggeredBy =
    typeof triggeringLogin === "string" && triggeringLogin
      ? {
          login: triggeringLogin,
          id: startedBy && sameLogin(startedBy.login, triggeringLogin) ? startedBy.id : null,
        }
      : startedBy;
  return {
    repo,
    runId,
    runAttempt: Number.isSafeInteger(runAttempt) && runAttempt > 0 ? runAttempt : 1,
    workflow: typeof workflow === "string" && workflow ? workflow : null,
    workflowPath: workflowPathOf(scalar(github.get("workflow_ref")), repo),
    ...relayFields(contextData, entryInputs),
    startedBy,
    triggeredBy,
    ...(typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha) && { sha: sha.toLowerCase() }),
    ...(onDefaultBranch(github) && { onDefaultBranch: true as const }),
  };
}

function onDefaultBranch(github: Map<string, unknown>): boolean {
  const ref = scalar(github.get("ref"));
  const branch = scalar(
    dictionary(dictionary(github.get("event"))?.get("repository"))?.get("default_branch"),
  );
  return (
    typeof ref === "string" &&
    typeof branch === "string" &&
    !!branch &&
    ref === `refs/heads/${branch}`
  );
}

// `acme/app/.github/workflows/ci.yml@refs/heads/main` is `.github/workflows/ci.yml`.
function workflowPathOf(ref: unknown, repo: string): string | null {
  if (typeof ref !== "string") return null;
  const path = ref.split("@")[0];
  const prefix = `${repo}/`;
  return path.toLowerCase().startsWith(prefix.toLowerCase()) && path.length > prefix.length
    ? path.slice(prefix.length)
    : null;
}

function actorOf(login: unknown, id: unknown): GithubActor | null {
  if (typeof login !== "string" || !login) return null;
  const n = Number(id);
  return {
    login,
    id: id !== undefined && id !== "" && Number.isSafeInteger(n) && n > 0 ? n : null,
  };
}

// GitHub logins are case-insensitive.
export const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Why a step of the order didn't answer: not_configured (the relay left the provider's input
// empty), public_repo (machines never run a public repo's jobs), personal_account (a hosted
// provider that serves only organizations, and a personal account's repo), no_machine (no online, idle
// machine has every wanted label), too_many_labels (`github` or a hosted provider's input names
// more than one label; a runs-on from an output holds one), not_provider_label (a hosted provider's
// input names a label that provider doesn't serve, so the job would sit queued). Shared with the
// Activity page, which explains each.
export type { SkipReason } from "@relayrunner/activity";

// The decision stored for Activity and the one the Router returns have the same shape.
export type SkippedStep = RouteWalk["skipped"][number];
export type Unhealthy = NonNullable<SkippedStep["unhealthy"]>;
export type ProviderRefusal = NonNullable<SkippedStep["refused"]>;
type QueueKey = HostedProviderId | "github";
export type Busy = NoRoom | { reason: "backed_up"; backlog: Backlog };

export interface RouteLimits {
  over: UsageOver | null;
  catalog: readonly CatalogProvider[];
  githubRefused: RefusedWindow | null;
  githubBudget: GitHubBudget | null;
  spendLimits: ReadonlyMap<string, RefusedWindow>;
}

export type SandboxPick = (
  key: SandboxProviderId | typeof BALANCE_KEY,
  cpus: number,
) => Promise<
  | string
  | { label: string; full: { running: number; max: number } }
  | { refused: ProviderRefusal }
  | null
>;

// Required even when a provider is disabled. Omitting a check must never silently admit a job.
export interface RouteChecks extends RouteLimits {
  pickMachine(ignoreHealth: boolean, runners?: MachineRunners): Promise<MachinePick>;
  githubUsage(): Promise<AccountUsage | null>;
  providerMinutes(key: FreeMinutesProvider): Promise<MinutesUsage | null>;
  spend(key: HostedProviderId, limit: SpendLimit): Promise<{ account: string; spentUsd: number }>;
  held(key: HostedProviderId): Promise<ProviderHeld | null>;
  publicRepos(key: HostedProviderId): Promise<boolean>;
  sandbox: SandboxPick;
  backlog(key: QueueKey, label: string, minutes: number): Promise<Backlog | null>;
  room(
    key: QueueKey,
    label: string,
    max: RunningMax | undefined,
    backedUp?: boolean,
  ): Promise<Busy | null>;
  releaseRunning(): void;
  // Peeking at a busy provider must not consume its trial.
  health(key: HostedProviderId, label: string, peek: boolean): Promise<Unhealthy | null>;
  access(key: HostedProviderId, peek: boolean): Promise<ProviderAccess | null>;
  claimTrial(key: HostedProviderId): Promise<ProviderAccess | null>;
  stuck(key: HostedProviderId, label: string): Promise<boolean>;
}

/** Waiting won't help a job bigger than the provider's whole plan or total credit. */
export function exceedsAccount({
  running,
  room,
}: Pick<SkippedStep, "reason" | "running" | "room">) {
  return Boolean(
    (running?.plan && running.needs > running.limit) ||
    (room?.cause === "credit" && room.needsUsd > (room.totalUsd ?? Infinity)),
  );
}

// A connected machine or GitHub runner returns its label. Other results carry the
// exact reason the step passed, including the busy machines the Router must notify.
export type MachinePick =
  | string
  | null
  | { reason: "machine_paused"; paused: string[] }
  | { reason: "machine_not_shared"; notShared: NotSharedMachine[] }
  | { reason: "machine_full"; full: FullMachine[]; machineIds: string[] }
  | { reason: "github_rate_limited" }
  | { reason: "machine_unhealthy"; unhealthyMachines: MachineUnhealthy[] }
  | { reason: "offline" }; // Only a re-run can wait for an offline machine.

export type RouteDecision = Pick<RouteWalk, "skipped" | "notInOrder" | "ownOrder" | "router"> &
  ({ runner: string; step: RunnerKey; waited?: true } | { runner: null; reason: string });

export interface RouteRequest extends RelayInputs {
  private: boolean;
  // The repo belongs to a personal account, not an organization. Unset reads as an organization.
  personal?: boolean;
  // An auto relay's size in vCPUs (src/routing/auto-jobs.ts). A provider still set to `auto` has no
  // runner that big.
  size?: number;
  // The platform a relay's `os` and `arch` asked for, when it set a shape. Left out is Linux x64.
  platform?: ShapePlatform;
  // The relay's `cpus` input: a machine needs at least this many (MachineWant).
  cpus?: number;
  // One entry of a relay that routes several jobs (src/routing/relay-batch.ts): machines sit it out.
  batch?: true;
  // A leg after the batch's first: it doesn't count toward the workspace's relay limits again.
  uncounted?: true;
  // The router config the relay asked for (JobContext.router).
  router?: string;
}

/**
 * Whether a pick that found nowhere to go should wait for a machine instead: some machine that
 * fits was online but full. The job then queues, as it would on GitHub with busy self-hosted
 * runners, rather than failing. A fallback later in the order never gets here: it took the job.
 */
export function waitsForMachine(
  decision: RouteDecision,
): decision is Extract<RouteDecision, { runner: null }> {
  return (
    decision.runner === null && decision.skipped.some((step) => step.reason === "machine_full")
  );
}

/**
 * The decision for a pick that waits for a machine: the machine step answers with the waiting
 * route's label, after the steps skipped before it.
 */
export function waitingDecision(
  decision: Extract<RouteDecision, { runner: null }>,
  label: string,
): RouteDecision {
  const at = decision.skipped.findIndex((step) => step.reason === "machine_full");
  return {
    runner: label,
    step: "machine",
    skipped: decision.skipped.slice(0, at),
    notInOrder: decision.notInOrder,
    waited: true,
    ...(decision.ownOrder && { ownOrder: true }),
    ...(decision.router && { router: decision.router }),
  };
}

// A job waiting in the Router's line for a machine slot (Router.wait), under the route id its
// pick answered. Its route is made once a machine takes it (Router.drain).
export interface Waiting {
  id: string;
  queuedAt: number;
  repositoryId: number;
  runId: number;
  // The job queued on the label, once its `queued` webhook arrives (Router.claim).
  jobId?: number;
  // Set for a re-run waiting on its old label (Router.reroute): the attempt it's for.
  runAttempt?: number;
}

/** The waiting jobs in line order: longest waiting first, dropping those past ROUTE_TTL_MS. */
export function waitingLine<W extends Waiting>(waiting: W[], now: number): W[] {
  return waiting
    .filter((entry) => now - entry.queuedAt <= ROUTE_TTL_MS)
    .sort((a, b) => a.queuedAt - b.queuedAt);
}

// Whether a step can send jobs to `provider`: its own step, or Balance for one it can lease from.
const stepRunsOn = (step: { key: RunnerKey }, provider: string) =>
  step.key === provider || (step.key === BALANCE_KEY && isLeaseProvider(provider));

/**
 * The runner order a retry walks: `same` tries the step the job failed on first, `other` tries it
 * last, and `any` keeps the workspace's order.
 */
export function retryOrder(
  order: RunnerOrder,
  retry: { runner: RetryRunner; failedStep: string | null } | null | undefined,
): RunnerOrder {
  const provider = retry?.failedStep;
  if (!provider || retry.runner === "any") return order;
  const failed = order.steps.filter((step) => stepRunsOn(step, provider));
  const rest = order.steps.filter((step) => !stepRunsOn(step, provider));
  return { ...order, steps: retry.runner === "same" ? [...failed, ...rest] : [...rest, ...failed] };
}

function disabled(
  { key, skipped }: RunnerStep,
  { over, catalog }: RouteLimits,
): SkippedStep | null {
  if (skipped) return { key, reason: "turned_off" };
  if (over && key !== "github") return { key, reason: "usage_limit", usage: over };
  const method = stepMethod(key);
  if (method && catalog.find((p) => p.id === key)?.methods[method] === false)
    return { key, reason: "method_disabled" };
  return null;
}

// A job stuck on one added runner can move only to an enabled, uncapped step after the last machine.
export function hasLaterStep(
  { steps }: RunnerOrder,
  job: RelayInputs,
  limits: RouteLimits,
): boolean {
  const machine = steps.findLastIndex((step) => step.key === "machine");
  return steps
    .slice(machine + 1)
    .some(
      (step) =>
        job[step.key].length === 1 &&
        !unsized(job[step.key]) &&
        !("limit" in step && step.limit) &&
        !("spendLimit" in step && step.spendLimit) &&
        !disabled(step, limits) &&
        !(step.key === "github" && (limits.githubRefused || limits.githubBudget)),
    );
}

/** The skip for a step whose minutes limit passed the job on. */
function minutesSkip(key: RunnerKey, over: MinutesSkip | MinutesUnknown): SkippedStep {
  if (over.reason === "minutes_unknown") {
    const { reason, ...unknownMinutes } = over;
    return { key, reason, unknownMinutes };
  }
  const { reason, ...minutes } = over;
  return { key, reason, minutes };
}

type StepResult = string | SkippedStep;

async function machineStep(
  job: RouteRequest,
  checks: RouteChecks,
  runners?: MachineRunners,
): Promise<StepResult> {
  const step = { key: "machine" as const, ...(runners && { runners }) };
  if (!job.machine.length) return { ...step, reason: "not_configured" };
  if (job.batch) return { ...step, reason: "batch_relay" };
  if (!job.private) return { ...step, reason: "public_repo" };
  const pick = await checks.pickMachine(false, runners);
  if (typeof pick === "string") return pick;
  if (!pick || pick.reason === "offline") return { ...step, reason: "no_machine" };
  // Internal slot accounting stays in the Router.
  if (pick.reason === "machine_full") return { ...step, reason: pick.reason, full: pick.full };
  return { ...step, ...pick };
}

async function busyAt(
  checks: RouteChecks,
  step: RunnerStep,
  key: QueueKey,
  label: string,
): Promise<SkippedStep | null> {
  const minutes = maxWaitOf(step);
  const waiting = minutes === undefined ? null : await checks.backlog(key, label, minutes);
  if (waiting) {
    // Don't reserve a slot for a job already waiting, but rule out jobs too large ever to start.
    const full = key === "github" ? null : await checks.room(key, label, undefined, true);
    if (full && exceedsAccount(full)) return { key, ...full };
    return { key, reason: "backed_up", backlog: waiting };
  }
  const full = await checks.room(key, label, maxRunningOf(step));
  return full && { key, ...full };
}

type GitHubStep = Extract<RunnerStep, { key: "github" }>;
async function githubStep(
  step: GitHubStep,
  job: RouteRequest,
  checks: RouteChecks,
  usage: RouteChecks["githubUsage"],
): Promise<StepResult> {
  const { key, limit, spendLimit } = step;
  const { githubRefused, githubBudget } = checks;
  if (unsized(job.github)) return noSize(key, job);
  if (job.github.length > 1) return { key, reason: "too_many_labels" };
  if (githubRefused) return { key, reason: "github_refused", githubRefused };
  const account = limit || spendLimit ? await usage() : null;
  const over = limit && minutesCheck(account, limit);
  if (over && !(over.reason === "minutes_unknown" && freeOnGitHub(job)))
    return minutesSkip(key, over);
  if (spendLimit && account?.readAt && account.netAmount >= spendLimit.usd)
    return {
      key,
      reason: "spend_limit",
      spend: {
        account: account.accountLogin,
        spentUsd: account.netAmount,
        limitUsd: spendLimit.usd,
      },
    };
  // Only the billing estimate can be a last resort. An explicit cap always holds.
  if (githubBudget) return { key, reason: "github_budget_spent", githubBudget };
  const [label] = job.github;
  return (await busyAt(checks, step, key, label)) ?? label;
}

const sandboxStep = (step: RunnerStep): step is Extract<RunnerStep, { key: SandboxProviderId }> =>
  isSandboxProvider(step.key);

async function hostedLabel(
  key: HostedProviderId,
  job: RouteRequest,
  checks: RouteChecks,
): Promise<StepResult> {
  const labels = job[key];
  if (!job.private && SKIPS_PUBLIC_REPOS.includes(key) && !(await checks.publicRepos(key)))
    return { key, reason: "public_repo" };
  if (job.personal && SKIPS_PERSONAL_ACCOUNTS.includes(key))
    return { key, reason: "personal_account" };
  if (unsized(labels)) return noSize(key, job);
  if (labels.length > 1) return { key, reason: "too_many_labels" };
  const [label] = labels;
  if (!isProviderLabel(key, label)) return { key, reason: "not_provider_label" };
  return label;
}

type HostedStep = Extract<RunnerStep, { key: HostedProviderId }>;
async function hostedStep(
  step: HostedStep,
  job: RouteRequest,
  checks: RouteChecks,
  minutesOf: RouteChecks["providerMinutes"],
): Promise<StepResult> {
  const { key, spendLimit } = step;
  const label = await hostedLabel(key, job, checks);
  if (typeof label !== "string") return label;
  const providerSpendLimit = checks.spendLimits.get(key);
  if (providerSpendLimit) return { key, reason: "provider_spend_limit", providerSpendLimit };

  const busy = await busyAt(checks, step, key, label);
  const access = await checks.access(key, busy !== null);
  if (access?.cause === "not_installed") return { key, reason: "provider_no_access", access };
  if ("limit" in step && step.limit) {
    const over = minutesCheck(await minutesOf(step.key), step.limit);
    if (over) return minutesSkip(key, over);
  }
  if (spendLimit) {
    const { usd: limitUsd, once } = spendLimit;
    const spend = await checks.spend(key, spendLimit);
    if (spend.spentUsd >= limitUsd)
      return { key, reason: "spend_limit", spend: { ...spend, limitUsd, once } };
  }
  const held = await checks.held(key);
  if (held) return { key, reason: "provider_held", held };
  if (busy && exceedsAccount(busy)) return busy;
  if (access) return { key, reason: "provider_no_access", access };
  const unhealthy = await checks.health(key, label, busy !== null);
  if (unhealthy) return { key, reason: "provider_unhealthy", unhealthy };
  if (busy) return busy;
  // Claim only after every check that could send the job elsewhere.
  const taken = await checks.claimTrial(key);
  return taken ? { key, reason: "provider_no_access", access: taken } : label;
}

/**
 * Try configured steps in order. A machine pick can take a slot, so call it only
 * when the walk reaches an eligible machine step. Read usage only as a limit needs it.
 *
 * `room` can reserve capacity. Release the previous step's hold before trying the
 * next step. For a busy provider, `peek` checks access and health without spending
 * a trial on a job that might go elsewhere. Call `claimTrial` last, after all other
 * checks have passed. The Router settles the final hold even if a check throws.
 */
export async function decideRoute(
  { steps }: RunnerOrder,
  job: RouteRequest,
  checks: RouteChecks,
): Promise<RouteDecision> {
  const skipped: SkippedStep[] = [];
  const inOrder = new Set<RunnerKey>(steps.map((step) => step.key));
  const notInOrder = RUNNER_KEYS.filter((key) => !inOrder.has(key) && job[key].length > 0);
  let usage: Promise<AccountUsage | null> | undefined;
  const githubUsage = () => (usage ??= checks.githubUsage());
  const minutes: Partial<Record<FreeMinutesProvider, Promise<MinutesUsage | null>>> = {};
  const minutesOf = (key: FreeMinutesProvider) => (minutes[key] ??= checks.providerMinutes(key));

  let pool: { label: string; at: number } | undefined;
  async function tryStep(step: RunnerStep): Promise<StepResult> {
    const { key } = step;
    if (key === "machine") return machineStep(job, checks, step.runners);
    // Balance is the only step that does not need an input.
    if (key !== BALANCE_KEY && !job[key].length) return { key, reason: "not_configured" };
    if (key === "github") return githubStep(step, job, checks, githubUsage);
    if (key === BALANCE_KEY || sandboxStep(step)) {
      const { key } = step;
      if (!job.private) return { key, reason: "public_repo" };
      const size = job.cpus ?? job.size;
      const cpus =
        key === BALANCE_KEY
          ? job.platform && job.platform !== "linux"
            ? null
            : Math.max(2, size ?? 2)
          : sandboxCpus(key, size, job.platform);
      if (cpus === null) return noSize(key, job);
      const pick = await checks.sandbox(key, cpus);
      if (typeof pick === "string") return pick;
      if (pick && "refused" in pick)
        return { key, reason: "provider_refused", refused: pick.refused };
      if (!pick || key === BALANCE_KEY) return { key, reason: "not_configured" };
      pool ??= { label: pick.label, at: skipped.length };
      return { key, reason: "sandbox_full", sandbox: pick.full };
    }
    return hostedStep(step, job, checks, minutesOf);
  }

  for (const step of steps) {
    checks.releaseRunning();
    const result = disabled(step, checks) ?? (await tryStep(step));
    if (typeof result === "string") return { runner: result, step: step.key, skipped, notInOrder };
    skipped.push(result);
  }

  // Wait for capacity before trying a degraded runner. Only show skips preceding the queue.
  const queued = skipped.findIndex(
    (s) =>
      (s.reason === "backed_up" || s.reason === "provider_full" || s.reason === "running_limit") &&
      !exceedsAccount(s),
  );
  const wait = queued >= 0 ? { at: queued, label: job[skipped[queued].key][0] } : pool;
  if (wait)
    return {
      runner: wait.label,
      step: skipped[wait.at].key,
      skipped: skipped.slice(0, wait.at),
      notInOrder,
    };

  const last = await lastResort(skipped, job, checks);
  if (!last) return { runner: null, reason: noRunnerReason(job, skipped), skipped, notInOrder };
  last.step.lastResort = true;
  return { runner: last.runner, step: last.step.key, skipped, notInOrder };
}

// A failed machine trial may fall back to a provider. Never retry a provider the job just got stuck on.
async function lastResort(skipped: SkippedStep[], job: RouteRequest, checks: RouteChecks) {
  const first = async (matches: (step: SkippedStep) => boolean) => {
    for (const step of skipped) {
      if (!matches(step)) continue;
      const { key } = step;
      if (key === "machine") return step;
      if (key !== "github" && queuesJobs(key) && !(await checks.stuck(key, job[key][0])))
        return step;
    }
  };
  const unhealthy = (step: SkippedStep) => step.reason === "provider_unhealthy";
  let step = await first((s) => unhealthy(s) || s.reason === "machine_unhealthy");
  if (step?.key === "machine") {
    const runner = await checks.pickMachine(true, step.runners);
    if (typeof runner === "string") return { step, runner };
    step = await first(unhealthy);
  }
  step ??= await first(
    (s) => s.reason === "provider_no_access" && s.access?.cause !== "not_installed",
  );
  // A full machine waits in the Router's line in preference to GitHub refusing the job.
  if (!step && !skipped.some((s) => s.reason === "machine_full"))
    step = skipped.find((s) => s.reason === "github_budget_spent");
  return step && { step, runner: job[step.key][0] };
}

// An `auto` input that no label of the job's size replaced (resolveAutoInputs).
const unsized = (labels: string[]) => labels.length === 1 && labels[0] === AUTO;

// The no_size skip of a provider with no label for the job: no runner that big on the platform,
// or none on the platform at all (then no size to name).
function noSize(key: RunnerKey, job: RouteRequest): SkippedStep {
  const { platform } = job;
  if (!platform) return { key, reason: "no_size", vcpus: job.size };
  return {
    key,
    reason: "no_size",
    platform,
    ...(sellsPlatform(key, platform) && { vcpus: job.size }),
  };
}

const skipText: Record<SkipReason, (step: SkippedStep, job: RouteRequest) => string> = {
  not_configured: ({ key }) => `\`${key}\` isn't set on this relay`,
  public_repo: ({ key }) => publicRepoText(key),
  batch_relay: () => BATCH_RELAY_TEXT,
  personal_account: ({ key }) => personalAccountText(key),
  no_machine: ({ runners }, job) => {
    const labels = job.machine.filter((label) => label.toLowerCase() !== "self-hosted");
    const wants = [...labels, ...(job.cpus ? [`${job.cpus}+ CPUs`] : [])];
    const kind = runners ? MACHINE_RUNNER_NOUNS[runners] : "self-hosted machine";
    return wants.length === 0
      ? `no ${kind} is online and idle`
      : `no ${kind} with ${wants.join(", ")} is online and idle`;
  },
  machine_paused: ({ paused = [] }) =>
    paused.length === 1
      ? `the only machine that fits, ${paused[0]}, is paused`
      : `every machine that fits is paused (${paused.join(", ")})`,
  machine_not_shared: ({ notShared = [] }) => notSharedText(notShared),
  machine_full: ({ full = [] }) => fullText(full),
  machine_unhealthy: ({ unhealthyMachines = [] }) => unhealthyMachinesText(unhealthyMachines),
  github_rate_limited: () =>
    "GitHub's API limit for this org was reached, so no machine could be checked",
  too_many_labels: ({ key }, job) => `\`${key}\` takes one label, not ${job[key].join(", ")}`,
  not_provider_label: ({ key }, job) => `\`${key}\` ${notProviderLabelText(key, job[key])}`,
  minutes_limit: ({ key, minutes }) => minutesText("minutes_limit", minutes, key),
  minutes_runway: ({ key, minutes }) => minutesText("minutes_runway", minutes, key),
  minutes_unknown: ({ key, unknownMinutes }) => minutesUnknownText(unknownMinutes, key),
  spend_limit: ({ key, spend }) => spendText(RUNNER_LABELS[key], spend),
  start_limit: ({ key, starts }) => startLimitText(RUNNER_LABELS[key], starts),
  provider_held: ({ key, held }) => heldText(RUNNER_LABELS[key], held),
  provider_no_access: ({ key, access }) => accessText(RUNNER_LABELS[key], access),
  provider_unhealthy: ({ key }) => `${RUNNER_LABELS[key]} isn't starting jobs`,
  no_size: ({ key, vcpus, platform }) => noSizeText(key, vcpus, platform),
  turned_off: ({ key }) => turnedOffText(RUNNER_LABELS[key]),
  usage_limit: ({ usage }) => usageLimitText(usage),
  sandbox_full: ({ key }) => `${RUNNER_LABELS[key]} is running all its sandboxes`,
  provider_refused: ({ key, refused }) => refusedText(RUNNER_LABELS[key], refused),
  github_refused: () => GITHUB_REFUSED_TEXT,
  github_budget_spent: ({ githubBudget }) => githubBudgetText(githubBudget),
  provider_spend_limit: ({ key }) => providerSpendLimitText(RUNNER_LABELS[key]),
  method_disabled: ({ key }) => methodDisabledText(RUNNER_LABELS[key]),
  backed_up: ({ key, backlog }) => backedUpText(RUNNER_LABELS[key], backlog),
  running_limit: ({ key, running }) => runningLimitText(RUNNER_LABELS[key], running),
  provider_full: ({ key, room }) => providerFullText(RUNNER_LABELS[key], room),
};

/**
 * The message a relay fails with when nothing fits, naming why each provider couldn't take it. The
 * reason someone can act on comes first: a cap or limit that was reached, then busy or unreachable
 * machines and providers, then how the job is set up. Providers that aren't in the runner order
 * are left out: they aren't set up, so they don't explain anything.
 */
export function noRunnerReason(job: RouteRequest, skipped: SkippedStep[]): string {
  if (RUNNER_KEYS.every((key) => job[key].length === 0))
    return `${NO_RUNNER}: the relay sets no provider, such as \`machine\` or \`github\`.`;
  const parts = skipped.toSorted(bySkipRank).map((step) => skipText[step.reason](step, job));
  // Two steps for one provider (GitHub-hosted with a cap, then without) can skip for one reason.
  // Providers left out of the order aren't set up, so they only say so when nothing else does.
  const unique = [...new Set(parts)];
  if (unique.length === 0) unique.push("no step in your runner order can run this job");
  return `${NO_RUNNER}: ${unique.join("; ")}.`;
}

const RANK: Record<MoveReason | "setup", number> = {
  limit: 0,
  machines: 1,
  unhealthy: 1,
  backlog: 1,
  setup: 2,
};
// A step the relay doesn't set explains the least: it's only the reason when nothing else is.
const skipRank = ({ reason }: { reason: SkipReason }) =>
  reason === "not_configured" ? RANK.setup + 1 : RANK[MOVE_REASONS[reason] ?? "setup"];
const bySkipRank = (a: { reason: SkipReason }, b: { reason: SkipReason }) =>
  skipRank(a) - skipRank(b);

/** The skip that matters most for a pick: the one the no-runner reason and its fix lead with. */
export function topSkip<T extends { reason: SkipReason }>(skipped: T[]): T | undefined {
  return skipped.toSorted(bySkipRank)[0];
}

/**
 * The dashboard page that fixes a failed pick: Usage for a cap or limit, Runners for machines, and
 * the Router for everything else (sizes, the runner order, provider access).
 */
export function noRunnerPage(skipped: SkippedStep[]): "usage" | "runners" | "router" {
  const first = topSkip(skipped);
  const move = first && MOVE_REASONS[first.reason];
  return move === "limit" ? "usage" : move === "machines" ? "runners" : "router";
}

export const NO_RUNNER = "No runner available";

/** A failed pick's first and most actionable clause, as plain text: what noRunnerReason leads with. */
export function noRunnerLead(reason: string) {
  const prefix = `${NO_RUNNER}: `;
  const text = reason.startsWith(prefix) ? reason.slice(prefix.length) : reason;
  return text.split("; ")[0].replace(/`/g, "").replace(/\.$/, "");
}

function refusedText(name: string, refused: ProviderRefusal | undefined) {
  const code = refused?.code ? ` (${refused.code})` : "";
  switch (refused?.outcome) {
    case "full":
      return `${name} is full${code}`;
    case "cannot_serve":
      return `${name} can't run this job${code}`;
    case "payment_required":
      return `${name} wants payment from RelayRunner's account${code}`;
    case "unauthorized":
      return `${name} refused RelayRunner's key`;
    case "no_answer":
      return `${name} didn't answer in 10 seconds`;
    case "balance_low":
      return `the workspace's balance is too low for ${name}`;
    case undefined:
    case "failed":
      return `${name} couldn't start a runner${code}`;
  }
}
