import {
  BALANCE_KEY,
  HOSTED_PROVIDER_IDS,
  type HostedProviderId,
  isApiProvider,
  SANDBOX_PROVIDER_IDS,
} from "@relayrunner/providers";
import type { ApiProviderId, SandboxProviderId } from "@relayrunner/providers/sandbox";
import { z } from "zod";
import {
  DEFAULT_RETRY_SETTINGS,
  DEFAULT_RUNNER_ORDER,
  FREE_MINUTES_PROVIDERS,
  type FreeMinutesProvider,
  MACHINE_RUNNER_LABELS,
  MACHINE_RUNNERS,
  stepMachineRunners,
  hasMinutesLimit,
  hasSpendLimit,
  isFreeMinutesProvider,
  RETRY_RUNNERS,
  isRunnerKey,
  MAX_WAIT_MINUTES,
  queuesJobs,
  RUNNER_LABELS,
  type RunnerKey,
} from "./core.ts";
import { MAX_RUNNING } from "./running.ts";

// The Zod schemas for a runner order and retry settings, and the readers for their stored
// columns. Kept apart from core.ts so code that only needs the constants doesn't load Zod.

const MAX_LIMIT_MINUTES = 1_000_000;
const MINUTES_RANGE = "Pick a limit from 1 to 1,000,000 minutes.";

/**
 * "While under a limit": the GitHub step passes a job on once the job's GitHub account has used
 * `percent` of its included minutes this month (#117), and the Blacksmith and Groundbox steps once
 * the workspace has used `percent` of that provider's free minutes (counted only with the provider
 * connected on its provider page). With `minutes`, it stops at that many minutes instead (limitMinutes in
 * caps.ts). A step without one always takes the job.
 */
const minutesLimitSchema = z
  .object({
    percent: z
      .number()
      .int()
      .min(1, "Pick a limit from 1 to 100%.")
      .max(100, "Pick a limit from 1 to 100%.")
      .optional(),
    minutes: z
      .number()
      .int("Use whole minutes.")
      .min(1, MINUTES_RANGE)
      .max(MAX_LIMIT_MINUTES, MINUTES_RANGE)
      .optional(),
    // Strict: the step also passes a job on while the usage was never read, or was last read more
    // than STALE_MINUTES_HOURS ago. Without it, a step whose usage isn't known takes the job.
    strict: z.literal(true).optional(),
  })
  .refine(
    ({ percent, minutes }) => (minutes ? (percent ?? 100) === 100 : percent !== undefined),
    "Set the limit's percent or its minutes, one of the two.",
  )
  // `percent` is 100 beside `minutes`, so a reader that only knows `percent` stops at the included
  // or free minutes.
  .transform(({ percent = 100, ...limit }) => ({ percent, ...limit }));
export type MinutesLimit = z.infer<typeof minutesLimitSchema>;

/**
 * A spend cap: a hosted provider step passes a job on once the job's GitHub account has spent
 * `usd` on that provider this calendar month (UTC), at list prices. Only providers with list
 * prices (SPEND_LIMIT_PROVIDERS) can count spend. With `pastFree`, a provider's monthly free
 * minutes don't count (paidUsd in caps.ts), so the limit is what the account pays past them. On GitHub-hosted it's what GitHub billed the
 * account for Actions this month, as its billing reports it.
 *
 * With `once`, it's a one-time limit, such as for a credit a provider gives at sign-up: all spend,
 * free minutes included, counts from
 * when the provider's spend was last reset (or from the first job RelayRunner counted) and never
 * starts over by itself, so once it's used the step stays skipped until someone resets the
 * spend or removes the limit. Not for GitHub-hosted, whose spend is its monthly bill.
 */
export const spendLimitSchema = z.object({
  usd: z
    .number()
    .int("Use whole dollars.")
    .min(1, "Pick a limit from $1 to $100,000.")
    .max(100_000, "Pick a limit from $1 to $100,000."),
  once: z.literal(true).optional(),
  // Counts only what's spent past the provider's monthly free minutes. Without it their list price
  // counts too, as in every limit saved before this field, so none of those lets more through.
  pastFree: z.literal(true).optional(),
});
export type SpendLimit = z.infer<typeof spendLimitSchema>;

/**
 * How long a step's jobs may wait for a runner before new ones go to the next step: once
 * BACKED_UP_JOBS of the account's jobs on that provider have waited longer than `minutes`, the
 * Router passes the step over. When no later step can take a job, it goes to this one anyway. A step
 * without one takes jobs however long they wait there.
 */
const maxWaitSchema = z.object({
  minutes: z
    .number()
    .int("Use whole minutes.")
    .min(1, `Pick a wait from 1 to ${MAX_WAIT_MINUTES} minutes.`)
    .max(MAX_WAIT_MINUTES, `Pick a wait from 1 to ${MAX_WAIT_MINUTES} minutes.`),
});

const runningAmount = z
  .number()
  .int("Use a whole number.")
  .min(1, `Pick a limit from 1 to ${MAX_RUNNING.toLocaleString("en-US")}.`)
  .max(MAX_RUNNING, `Pick a limit from 1 to ${MAX_RUNNING.toLocaleString("en-US")}.`)
  .optional();

/**
 * How much of a provider an account's unfinished jobs may use at once, in vCPUs or in jobs. The
 * Router passes the step over when the next job wouldn't fit, so it's best set to the provider's
 * own limit. When no later step can take a job, it goes to this one anyway and waits there.
 */
const maxRunningSchema = z
  .object({ vcpus: runningAmount, jobs: runningAmount })
  .refine(({ vcpus, jobs }) => (vcpus === undefined) !== (jobs === undefined), {
    message: "Set the limit in vCPUs or in jobs, one of the two.",
  });

type OtherHostedId = Exclude<HostedProviderId, FreeMinutesProvider>;
const OTHER_HOSTED_IDS = HOSTED_PROVIDER_IDS.filter(
  (id): id is OtherHostedId => !isFreeMinutesProvider(id),
) as [OtherHostedId, ...OtherHostedId[]];

type OwnSandboxId = Exclude<SandboxProviderId, ApiProviderId>;
const OWN_SANDBOX_IDS = SANDBOX_PROVIDER_IDS.filter(
  (id): id is OwnSandboxId => !isApiProvider(id),
) as [OwnSandboxId, ...OwnSandboxId[]];

/**
 * Turned off for now: the step keeps its place and caps in the order, and the Router passes every
 * job over it until it's turned back on.
 */
const skipped = z.literal(true).optional();

export const runnerStepSchema = z.discriminatedUnion("key", [
  // Self-hosted: personal runners and shared runners, or only one kind (`runners`).
  z.object({ key: z.literal("machine"), runners: z.enum(MACHINE_RUNNERS).optional(), skipped }),
  // GitHub: its included minutes, or what it bills past them (read from GitHub billing).
  z.object({
    key: z.literal("github"),
    limit: minutesLimitSchema.optional(),
    spendLimit: spendLimitSchema.optional(),
    maxWait: maxWaitSchema.optional(),
    maxRunning: maxRunningSchema.optional(),
    skipped,
  }),
  // Blacksmith and Groundbox: hosted providers whose free minutes RelayRunner can count, once
  // connected.
  z.object({
    key: z.enum(FREE_MINUTES_PROVIDERS),
    limit: minutesLimitSchema.optional(),
    spendLimit: spendLimitSchema.optional(),
    maxWait: maxWaitSchema.optional(),
    maxRunning: maxRunningSchema.optional(),
    skipped,
  }),
  // A hosted provider: it takes any job whose relay names one of its labels.
  z.object({
    key: z.enum(OTHER_HOSTED_IDS),
    spendLimit: spendLimitSchema.optional(),
    maxWait: maxWaitSchema.optional(),
    maxRunning: maxRunningSchema.optional(),
    skipped,
  }),
  // A sandbox provider (Modal): RelayRunner starts the runner in the workspace's own account, once
  // connected on its provider page.
  z.object({ key: z.enum(OWN_SANDBOX_IDS), skipped }),
  // Balance: RelayRunner chooses the provider, and the workspace's balance pays. The only step that
  // spends the balance, so the providers on RelayRunner's own account have no step of their own.
  z.object({ key: z.literal(BALANCE_KEY), skipped }),
]);
export type RunnerStep = z.infer<typeof runnerStepSchema>;

export const runnerOrderSchema = z.object({
  steps: z
    .array(runnerStepSchema)
    .min(1, "Add at least one provider.")
    .superRefine((steps, ctx) => {
      if (steps.length > 0 && steps.every((step) => step.skipped))
        ctx.addIssue({ code: "custom", message: "Keep at least one step turned on." });
      // A provider may come back any number of times with any cap (Blacksmith to 50%, GitHub to
      // 80%, Blacksmith to 90%, then GitHub). Self-hosted machines come once each: personal and
      // shared runners in one step, or one step for each, since two steps would see the same
      // machines.
      const machines = new Set<string>();
      steps.forEach((step, index) => {
        if (step.key === "machine") {
          const kinds = stepMachineRunners(step);
          const repeated = kinds.filter((kind) => machines.has(kind));
          if (repeated.length > 0)
            ctx.addIssue({
              code: "custom",
              path: [index, "key"],
              message:
                repeated.length === kinds.length && !step.runners
                  ? `${RUNNER_LABELS.machine} is already in the order.`
                  : `${MACHINE_RUNNER_LABELS[repeated[0]!]} are already in the order.`,
            });
          for (const kind of kinds) machines.add(kind);
        }
        if ("limit" in step && step.limit && "spendLimit" in step && step.spendLimit)
          ctx.addIssue({
            code: "custom",
            path: [index, "spendLimit"],
            message: "Pick a minutes limit or a spend limit, not both.",
          });
        // GitHub's spend comes from its own billing; other providers' from list prices.
        if (
          "spendLimit" in step &&
          step.spendLimit &&
          step.key !== "github" &&
          !hasSpendLimit(step.key)
        )
          ctx.addIssue({
            code: "custom",
            path: [index, "spendLimit"],
            message: `${RUNNER_LABELS[step.key]} has no list prices, so its spend can't be counted.`,
          });
        if (
          "spendLimit" in step &&
          step.spendLimit?.pastFree &&
          (step.spendLimit.once || !isFreeMinutesProvider(step.key))
        )
          ctx.addIssue({
            code: "custom",
            path: [index, "spendLimit", "pastFree"],
            message: step.spendLimit.once
              ? "A one-time limit counts free minutes too."
              : `${RUNNER_LABELS[step.key]} has no monthly free minutes to leave out.`,
          });
        if (step.key === "github" && step.spendLimit?.once)
          ctx.addIssue({
            code: "custom",
            path: [index, "spendLimit", "once"],
            message: "GitHub-hosted spend is its monthly bill, so it can't be a one-time limit.",
          });
      });
    }),
});
export type RunnerOrder = z.infer<typeof runnerOrderSchema>;

/**
 * Flags a field the step's provider doesn't take, which runnerOrderSchema would otherwise drop
 * without a word: a minutes limit on a provider without one, a spend limit on Self-hosted, a longest
 * wait or a running limit on Self-hosted or a sandbox provider, or `runners` on anything but Self-hosted. For orders someone sends to be saved; stored orders keep
 * reading through runnerOrderSchema, which drops them.
 */
export function rejectUnsupportedStepFields(value: unknown, ctx: z.RefinementCtx) {
  const steps = (value as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return;
  steps.forEach((step: unknown, index) => {
    if (!step || typeof step !== "object") return;
    const { key, limit, spendLimit, maxWait, maxRunning, runners } = step as Record<
      string,
      unknown
    >;
    if (!isRunnerKey(key)) return;
    const label = RUNNER_LABELS[key as RunnerKey];
    const flag = (field: string, message: string) =>
      ctx.addIssue({ code: "custom", path: ["steps", index, field], message });
    if (limit !== undefined && !hasMinutesLimit(key as RunnerKey))
      flag("limit", `${label} doesn't take a minutes limit.`);
    if (spendLimit !== undefined && key === "machine")
      flag("spendLimit", `${label} doesn't take a spend limit.`);
    if (maxWait !== undefined && !queuesJobs(key as RunnerKey))
      flag("maxWait", `${label} doesn't take a longest wait.`);
    if (maxRunning !== undefined && !queuesJobs(key as RunnerKey))
      flag("maxRunning", `${label} doesn't take a limit on running jobs.`);
    if (runners !== undefined && key !== "machine")
      flag("runners", `Only ${RUNNER_LABELS.machine} steps take runners.`);
  });
}

/**
 * The stored column's value as an order. A missing or unreadable value reads as the default,
 * so routing never stalls on a bad row.
 */
export function readRunnerOrder(stored: string | null | undefined): RunnerOrder {
  if (!stored) return DEFAULT_RUNNER_ORDER;
  try {
    const parsed = runnerOrderSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : DEFAULT_RUNNER_ORDER;
  } catch {
    return DEFAULT_RUNNER_ORDER;
  }
}

/** A workspace's automatic retries: off unless turned on, at most `max` retries per run. */
export const retrySettingsSchema = z.object({
  enabled: z.boolean(),
  runner: z.enum(RETRY_RUNNERS),
  max: z.number().int().min(1).max(2),
});
export type RetrySettings = z.infer<typeof retrySettingsSchema>;

/** The stored column's value as settings. Missing or unreadable reads as off. */
export function readRetrySettings(stored: string | null | undefined): RetrySettings {
  if (!stored) return DEFAULT_RETRY_SETTINGS;
  try {
    const parsed = retrySettingsSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : DEFAULT_RETRY_SETTINGS;
  } catch {
    return DEFAULT_RETRY_SETTINGS;
  }
}
