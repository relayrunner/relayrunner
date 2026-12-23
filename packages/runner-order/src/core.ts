import {
  HOSTED_PROVIDER_IDS,
  hasListPrices,
  isSandboxProvider,
  PROVIDERS,
  SANDBOX_PROVIDER_IDS,
  SHAPE_PLATFORM_NAMES,
  type ShapeArch,
  type ShapeOs,
  type ShapePlatform,
} from "@relayrunner/providers";
import type { RetrySettings, RunnerOrder, RunnerStep } from "./schema.ts";

// Everything here is plain data and functions, so the dashboard can import it without Zod. The
// schemas, and the types they define, are in schema.ts.
export type { MinutesLimit, RetrySettings, RunnerOrder, RunnerStep, SpendLimit } from "./schema.ts";

// A workspace's runner order: an ordered allowlist of providers. The Router walks it top to
// bottom and a job goes to the first provider that the job configures (relay.yml's input of the
// same name, such as `machine`, `github` or `depot`) and that can take it. A provider missing from the order is never picked,
// and a job nothing fits fails fast. Labels come from the job, so a step is a key plus, for
// GitHub-hosted, an optional minutes limit (#117).

/** Every provider a step can name, in the order the dashboard offers them. */
export const RUNNER_KEYS = [
  "machine",
  "github",
  ...HOSTED_PROVIDER_IDS,
  // Sandbox providers: RelayRunner starts the runner in the workspace's own account
  // (packages/providers/src/sandbox.ts).
  ...SANDBOX_PROVIDER_IDS,
] as const;
export type RunnerKey = (typeof RUNNER_KEYS)[number];

/** Whether a value names a provider a step can take. */
export const isRunnerKey = (key: unknown): key is RunnerKey =>
  (RUNNER_KEYS as readonly unknown[]).includes(key);

/** The providers a workspace can disconnect: every runner cloud, not self-hosted or GitHub's own. */
export type DisconnectableKey = Exclude<RunnerKey, "machine" | "github">;

export const isDisconnectable = (key: unknown): key is DisconnectableKey =>
  key !== "machine" && key !== "github" && isRunnerKey(key);

/** A record with an entry for every provider. */
export function byRunnerKey<T>(value: (key: RunnerKey) => T): Record<RunnerKey, T> {
  return Object.fromEntries(RUNNER_KEYS.map((key) => [key, value(key)])) as Record<RunnerKey, T>;
}

/** A relay's inputs: the labels it names for each provider, empty for one it leaves out. */
export type RelayInputs = Record<RunnerKey, string[]>;

/** Just the relay inputs out of anything that carries them, every provider present. */
export const relayInputs = (from: Partial<RelayInputs>): RelayInputs =>
  byRunnerKey((key) => from[key] ?? []);

/** The share of an account's included Actions minutes a limited GitHub step uses by default. */
export const DEFAULT_LIMIT_PERCENT = 80;

/** What a new spend limit starts at, in dollars a month. */
export const DEFAULT_SPEND_LIMIT_USD = 100;

/** The hosted providers RelayRunner knows list prices for, so a spend limit can count spend. */
export const SPEND_LIMIT_PROVIDERS = HOSTED_PROVIDER_IDS.filter(hasListPrices);

/** The longest wait a step can allow before new jobs go to the next step, in minutes. */
export const MAX_WAIT_MINUTES = 60;

/** How many of an account's jobs must wait past a step's `maxWait` before new ones skip it. */
export const BACKED_UP_JOBS = 3;

/** The highest `maxRunning` a step can set, in vCPUs or jobs. */
export const MAX_RUNNING = 10_000;

/**
 * Whether a provider queues jobs past its own limits, so its step can take a `maxWait` and a
 * `maxRunning`: GitHub-hosted and the hosted providers. A full machine or sandbox pool already
 * passes its jobs on.
 */
export const queuesJobs = (key: RunnerKey) => key !== "machine" && !isSandboxProvider(key);

/** A step's `maxWait` in minutes, or undefined without one. */
export const maxWaitOf = (step: RunnerStep) =>
  "maxWait" in step ? step.maxWait?.minutes : undefined;

/** What a step's `maxRunning` counts. */
export type RunningUnit = "vcpus" | "jobs";

/** A step's `maxRunning`: the most its provider runs at once, in one unit. */
export interface RunningMax {
  limit: number;
  unit: RunningUnit;
}

/** A step's `maxRunning` with its unit, or undefined without one. */
export function maxRunningOf(step: RunnerStep): RunningMax | undefined {
  const max = "maxRunning" in step ? step.maxRunning : undefined;
  if (max?.vcpus !== undefined) return { limit: max.vcpus, unit: "vcpus" };
  if (max?.jobs !== undefined) return { limit: max.jobs, unit: "jobs" };
  return undefined;
}

/** "32 vCPU", "1 job" or "20 jobs": an amount of what a `maxRunning` counts. */
export const runningText = (amount: number, unit: RunningUnit) =>
  `${amount.toLocaleString("en-US")} ${unit === "vcpus" ? "vCPU" : amount === 1 ? "job" : "jobs"}`;

/** What a workspace that never saved an order gets: a free local machine, then GitHub-hosted. */
export const DEFAULT_RUNNER_ORDER: RunnerOrder = {
  steps: [{ key: "machine" }, { key: "github" }],
};

/** Whether a provider's step can take a spend limit. */
export const hasSpendLimit = (key: RunnerKey) =>
  (SPEND_LIMIT_PROVIDERS as readonly string[]).includes(key);

/**
 * The providers whose free minutes a step can stop at: GitHub's included minutes, the free
 * minutes of Blacksmith and Groundbox (which need the provider connected in Settings › Providers
 * to count), and Checklane's and Jog's (counted from the jobs RelayRunner sees, with nothing to
 * connect).
 */
export const MINUTES_LIMIT_PROVIDERS = [
  "github",
  "blacksmith",
  "groundbox",
  "checklane",
  "jog",
  "avrea",
] as const;
export type MinutesLimitProvider = (typeof MINUTES_LIMIT_PROVIDERS)[number];

/** Whether a provider's step can take a minutes limit. */
export const hasMinutesLimit = (key: RunnerKey): key is MinutesLimitProvider =>
  (MINUTES_LIMIT_PROVIDERS as readonly string[]).includes(key);

/** The hosted providers whose monthly free minutes a connection counts, for their steps' limits. */
export const FREE_MINUTES_PROVIDERS = [
  "blacksmith",
  "groundbox",
  "checklane",
  "jog",
  "avrea",
] as const;
export type FreeMinutesProvider = (typeof FREE_MINUTES_PROVIDERS)[number];

export const isFreeMinutesProvider = (key: string): key is FreeMinutesProvider =>
  (FREE_MINUTES_PROVIDERS as readonly string[]).includes(key);

/** Blacksmith's free minutes a month, counted in 2-vCPU minutes. */
export const BLACKSMITH_FREE_MINUTES = 3_000;

/**
 * Each provider's free minutes a month on its free plan, shown until its connection says. Groundbox
 * reports its own count (GET /v1/account), so its number is only the Free plan's.
 */
export const FREE_MINUTES: Record<FreeMinutesProvider, number> = {
  blacksmith: BLACKSMITH_FREE_MINUTES,
  groundbox: 3_000,
  // Counted in 2-vCPU minutes, like Blacksmith's. https://checklane.sh/docs/billing/free-minutes
  checklane: 3_000,
  // Counted in 2-vCPU minutes too, while the account has credit. https://usejog.com/docs/runners/
  jog: 5_000,
  // Its $12 monthly credit, in minutes of its 2-vCPU Linux runner ($0.004), until its billing_usage
  // connection says what's left. https://avrea.com/pricing
  avrea: 3_000,
};

/** A step's minutes limit, if it's a provider that takes one and has one. */
export const minutesLimitOf = (step: RunnerStep) => ("limit" in step ? step.limit : undefined);

/**
 * Whether a step's minutes limit is strict: it also passes jobs on while the usage is unknown, or
 * its last count is older than STALE_MINUTES_HOURS.
 */
export const isStrictLimit = (step: RunnerStep) => minutesLimitOf(step)?.strict === true;

/** How old a minutes count may be before a strict limit stops trusting it. */
export const STALE_MINUTES_HOURS = 6;

/**
 * Whether a strict limit still trusts a count last read at `readAt` (ISO). A read that failed since
 * doesn't matter: the poll tries again, and until then the last count is the best there is.
 */
const isFreshCount = (readAt: string | null, now: number) =>
  readAt !== null && now - Date.parse(readAt) <= STALE_MINUTES_HOURS * 60 * 60_000;

/**
 * Whether a minutes limit can judge a step by this usage, for the Router and the dashboard's preview
 * of it. A strict limit goes by the count's age, whether or not a read failed since. A plain limit
 * goes by the last read: an old count still counts, since it only ever undercounts. `readAt` is left
 * out for a count that's always current.
 */
export const isUsableCount = <
  T extends { status: string; quotaMinutes: number | null; readAt?: string | null },
>(
  usage: T | null | undefined,
  strict: boolean,
  now: number,
): usage is T & { quotaMinutes: number } =>
  !!usage?.quotaMinutes &&
  (strict && usage.readAt !== undefined ? isFreshCount(usage.readAt, now) : usage.status === "ok");

/** How the dashboard names each provider. */
export const RUNNER_LABELS = byRunnerKey((key) =>
  key === "machine" ? "Self-hosted" : key === "github" ? "GitHub-hosted" : PROVIDERS[key].name,
);

/**
 * The two kinds of self-hosted runner a Self-hosted step can be narrowed to. A personal runner is a
 * machine connected with the Mac app or CLI whose owner hasn't shared it, so it takes only their
 * jobs. Every other machine, including runners added from GitHub, is shared.
 */
export const MACHINE_RUNNERS = ["personal", "shared"] as const;
export type MachineRunners = (typeof MACHINE_RUNNERS)[number];

/** How the Router page names a Self-hosted step: by the runners it takes, when it's narrowed. */
export const MACHINE_RUNNER_LABELS: Record<MachineRunners, string> = {
  personal: "Personal runners",
  shared: "Shared runners",
};

/** One machine of each kind, in a sentence: "no personal runner is online". */
export const MACHINE_RUNNER_NOUNS: Record<MachineRunners, string> = {
  personal: "personal runner",
  shared: "shared runner",
};

/** Which kind of self-hosted runner a machine is (MACHINE_RUNNERS). */
export const machineRunnersOf = (machine: {
  source?: string | null;
  sharing?: string | null;
}): MachineRunners =>
  machine.source !== "github" && machine.sharing === "only_me" ? "personal" : "shared";

/** The kinds of machine a step takes: both for a Self-hosted step unless it's narrowed, else none. */
export const stepMachineRunners = (step: RunnerStep): readonly MachineRunners[] =>
  step.key !== "machine" ? [] : step.runners ? [step.runners] : MACHINE_RUNNERS;

/** A step's provider as the Router page names it, with a narrowed Self-hosted step by its runners. */
export const machineStepLabel = (step: RunnerStep) =>
  step.key === "machine" && step.runners
    ? MACHINE_RUNNER_LABELS[step.runners]
    : RUNNER_LABELS[step.key];

/**
 * The one kind of machine the order's Self-hosted steps take, for a pick that doesn't walk the
 * order (a re-run on its old route), or undefined when they take both (or there are none).
 */
export function orderMachineRunners(order: RunnerOrder): MachineRunners | undefined {
  const kinds = new Set(order.steps.filter((step) => !step.skipped).flatMap(stepMachineRunners));
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

/** The providers an order can send jobs to, first to last, each once: steps turned off don't count. */
export const activeKeys = (order: RunnerOrder): RunnerKey[] => [
  ...new Set(order.steps.filter((step) => !step.skipped).map((step) => step.key)),
];

/** Whether a step's spend limit is a one-time limit, which never starts over by itself. */
export const isOneTimeLimit = (step: RunnerStep) =>
  "spendLimit" in step && step.spendLimit?.once === true;

/** A label each provider's relay input takes, such as `depot-ubuntu-24.04`. */
export const RUNNER_EXAMPLES = byRunnerKey((key) =>
  key === "machine"
    ? "self-hosted"
    : isSandboxProvider(key)
      ? `relayrunner-${key}`
      : PROVIDERS[key].example!,
);

/**
 * Why a hosted provider's step skipped a job whose input names a label it doesn't serve, after the
 * input's name: "takes a Depot label such as depot-ubuntu-24.04, not ubuntu-latest".
 */
export const notProviderLabelText = (key: RunnerKey, labels: string[]) =>
  `takes a ${RUNNER_LABELS[key]} label such as ${RUNNER_EXAMPLES[key]}, not ${labels.join(", ")}`;

/** Why a GitHub step skipped a job while GitHub refuses the account's jobs (github_refused). */
export const GITHUB_REFUSED_TEXT =
  "GitHub is refusing this account's GitHub-hosted jobs: its included minutes ran out and a payment or spending limit stops more";

/** Why a hosted provider's step skipped a job while the provider's own spend limit blocks jobs (provider_spend_limit). */
export const providerSpendLimitText = (provider: string) =>
  `${provider} is refusing new jobs because the spend limit set in ${provider} was reached`;

/** Why a provider's step skipped a job while RelayRunner has that method to use it turned off (method_disabled). */
export const methodDisabledText = (provider: string) =>
  `${provider} isn't available through RelayRunner right now`;

/** Why a machine sat out a job routed by a relay's `jobs` input. */
export const BATCH_RELAY_TEXT =
  "machines don't take jobs from a relay that routes several jobs; give this job a relay of its own";

/**
 * Why a step skipped a public repo's job: machines never run them, and some hosted providers
 * (Boat) refuse them unless the account allows them.
 */
export const publicRepoText = (key: RunnerKey) =>
  key === "machine"
    ? "public repos never run on self-hosted machines"
    : key === "boat"
      ? "Boat runs a public repo's jobs only when its connection shows the account allows them"
      : `${RUNNER_LABELS[key]} doesn't run public repos`;

/** Why a hosted provider's step skipped a personal account's job: it only serves organizations. */
export const personalAccountText = (key: RunnerKey) =>
  `${RUNNER_LABELS[key]} only runs organizations' repos`;

/**
 * Where an automatic retry goes: `any` the same runner if it's free, else the next that fits;
 * `same` the runner that failed, first; `other` the rest of the order first, the one that failed
 * last.
 */
export const RETRY_RUNNERS = ["any", "same", "other"] as const;
export type RetryRunner = (typeof RETRY_RUNNERS)[number];

export const DEFAULT_RETRY_SETTINGS: RetrySettings = { enabled: false, runner: "any", max: 1 };

// A job id GitHub accepts under `jobs:`.
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/**
 * The relay `relayrunner init` puts in front of a job, from the name GitHub shows for it:
 * `relay-test` for `test`. Null for a name that isn't a job id: that job has a `name:` of its own,
 * so its id can't be told from the name. (`init` adds `-2` when the name is taken.)
 */
export const relayJobFor = (job: string) => (JOB_ID.test(job) ? `relay-${job}` : null);

/** The relay input value that hands a provider's label to the Router: `blacksmith: auto`. */
export const AUTO = "auto";

const isAutoInput = (labels: string[]) => labels.length === 1 && labels[0]?.toLowerCase() === AUTO;
const noInputs = (inputs: RelayInputs) => RUNNER_KEYS.every((key) => inputs[key].length === 0);

/** What a relay's `os`, `arch` and `cpus` inputs ask for. Each is left out when the relay is. */
export interface RelayShape {
  os?: ShapeOs;
  arch?: ShapeArch;
  cpus?: number;
}

/** Whether a relay sets any of `os`, `arch` and `cpus`. */
export const hasShape = (shape: RelayShape | null | undefined): shape is RelayShape =>
  shape?.os !== undefined || shape?.arch !== undefined || shape?.cpus !== undefined;

/**
 * Whether the Router picks the job's labels: the relay sets `os`, `arch` or `cpus`, sets some
 * provider to `auto`, or sets no provider at all. A relay that names its own labels everywhere,
 * with no shape, runs as written.
 */
export const isAutoRelay = (inputs: RelayInputs, shape?: RelayShape | null) =>
  hasShape(shape) || noInputs(inputs) || RUNNER_KEYS.some((key) => isAutoInput(inputs[key]));

// GitHub's default self-hosted runner labels for each OS and arch.
const OS_LABELS: Record<ShapeOs, string> = { linux: "Linux", macos: "macOS", windows: "Windows" };
const ARCH_LABELS: Record<ShapeArch, string> = { x64: "X64", arm64: "ARM64" };

/**
 * The machine labels a shape asks for: its OS (Linux when it says none and `defaultOs` is set) and
 * its arch when it says one. Any arch fits a shape without one.
 */
export function shapeMachineLabels(shape: RelayShape, defaultOs: boolean): string[] {
  const os = shape.os ?? (defaultOs ? "linux" : undefined);
  return [...(os ? [OS_LABELS[os]] : []), ...(shape.arch ? [ARCH_LABELS[shape.arch]] : [])];
}

// Labels with `more` added, leaving out any already there (GitHub ignores case).
function withLabels(labels: string[], more: string[]) {
  const have = new Set(labels.map((label) => label.toLowerCase()));
  return [...labels, ...more.filter((label) => !have.has(label.toLowerCase()))];
}

/**
 * A relay's inputs with each `auto` turned into a label. A relay with a shape (`os`, `arch` or
 * `cpus`) treats every provider it doesn't name as `auto`, and so does one with no inputs at all.
 * `machine` takes any machine (one of the shape's OS and arch, with a shape), and the rest get
 * `label(key)`, the provider's label for the job's platform and size. A provider with no such label
 * keeps `auto`, which the Router skips as `no_size`. Labels the relay names itself stay as they
 * are; with a shape, a named `machine` must also have the OS and arch the shape says.
 */
export function resolveAutoInputs(
  inputs: RelayInputs,
  label: (key: Exclude<RunnerKey, "machine">) => string | null,
  shape?: RelayShape | null,
): RelayInputs {
  const shaped = hasShape(shape);
  const all = shaped || noInputs(inputs);
  return byRunnerKey((key) => {
    const given = inputs[key];
    const auto = isAutoInput(given) || (all && given.length === 0);
    if (key === "machine") {
      if (!auto)
        return shaped && given.length > 0
          ? withLabels(given, shapeMachineLabels(shape, false))
          : given;
      return ["self-hosted", ...(shaped ? shapeMachineLabels(shape, true) : [])];
    }
    return auto ? [label(key) ?? AUTO] : given;
  });
}

/**
 * The order with `first`'s first step moved to the top, the rest as they were. A provider that
 * comes back later (Blacksmith's free minutes, then GitHub, then paid Blacksmith) keeps its later
 * steps where they are, so trying it first doesn't jump its paid step ahead of the fallbacks. A
 * step turned off doesn't count.
 */
export function preferFirst(order: RunnerOrder, first: RunnerKey | null | undefined): RunnerOrder {
  const at = first ? order.steps.findIndex((step) => step.key === first && !step.skipped) : -1;
  if (at <= 0) return order;
  return { ...order, steps: [order.steps[at]!, ...order.steps.toSpliced(at, 1)] };
}

/** Why an `auto` provider skipped a job: "GitHub-hosted has no runner with 8 vCPU or more". */
export function noSizeText(key: RunnerKey, vcpus: number | undefined, platform?: ShapePlatform) {
  const runner = platform ? `${SHAPE_PLATFORM_NAMES[platform]} runner` : "runner";
  if (vcpus) return `${RUNNER_LABELS[key]} has no ${runner} with ${vcpus} vCPU or more`;
  return `${RUNNER_LABELS[key]} has no ${runner}${platform ? "" : " that size"}`;
}

/** The relay input that names the router config a job uses: `router: lite`. */
export const ROUTER_INPUT = "router";

/** The longest name a router config can have. */
export const MAX_ROUTER_NAME_LENGTH = 40;

// Lowercase letters and digits, with single hyphens between: `lite`, `free-only`, `relay-2`.
const ROUTER_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * A router config's name as a relay or a request gives it, ignoring case and blanks, or null
 * when it isn't one: lowercase letters, digits and hyphens, at most MAX_ROUTER_NAME_LENGTH long.
 */
export function routerNameOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim().toLowerCase();
  return name.length <= MAX_ROUTER_NAME_LENGTH && ROUTER_NAME.test(name) ? name : null;
}

/** Why a relay failed when it asked for a router config the workspace doesn't have. */
export const unknownRouterText = (name: string) =>
  `This workspace has no router config named \`${name}\`. Add it on the Router page, or change the relay's \`router\` input.`;
