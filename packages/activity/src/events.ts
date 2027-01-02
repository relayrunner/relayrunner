import {
  byRunnerKey,
  MACHINE_RUNNERS,
  RETRY_RUNNERS,
  RUNNER_KEYS,
  retrySettingsSchema,
  runnerStepSchema,
} from "@relayrunner/runner-order";
import { SHAPE_PLATFORM_NAMES, type ShapePlatform } from "@relayrunner/providers";
import { z } from "zod";

// The workspace's audit log: one append-only row per thing that happened, newest first on the
// Activity page. Each type's `data` is checked against its schema here when the API writes it, and
// the dashboard renders each type from the same definitions. Adding a type is a new entry in
// ActivityEvent (and how the page shows it), never a migration.

// The machine's name when the event happened, so the log still reads after a rename or a delete.
const machineData = { machineName: z.string() };

// Whose jobs a machine takes (#237): `only_me` runs only jobs of runs its owner started (their
// first attempt when its owner started it too, and any re-run), `anyone` runs any job from the
// workspace's private repos, bots included. A third value (people the owner picks, #245) comes
// later.
export const MACHINE_SHARING = ["only_me", "anyone"] as const;
export type MachineSharing = (typeof MACHINE_SHARING)[number];

// Where a person made a change: the dashboard, a machine's own CLI, or an agent through the MCP
// server (apps/agents) with their sign-in. `agent` names the agent's app, such as "Claude".
export const CHANGE_VIAS = ["dashboard", "cli", "agent"] as const;

// Which finished jobs' logs a workspace sends to its telemetry endpoint (Settings → Telemetry).
export const JOB_LOG_CHOICES = ["off", "failed", "all"] as const;
export type JobLogChoice = (typeof JOB_LOG_CHOICES)[number];
const changeData = {
  via: z.enum(CHANGE_VIAS),
  agent: z.string().optional(),
};

export const DISCONNECT_REASONS = ["closed", "timeout", "revoked", "error"] as const;
export type DisconnectReason = (typeof DISCONNECT_REASONS)[number];

// Why a step of the runner order didn't take a job (the Router's decideRoute).
export const SKIP_REASONS = [
  // The relay left that provider's input empty.
  "not_configured",
  // Machines never run a public repo's jobs, nor do hosted providers that refuse them (Boat, BerryBox).
  "public_repo",
  // A machine and a relay that routes several jobs (its `jobs` input): it decides every job's
  // runner up front, and a machine would sit held for jobs that start much later.
  "batch_relay",
  // A hosted provider whose runners only serve organizations (StarSling, say) and a job from a
  // personal account's repo.
  "personal_account",
  // No online, idle machine had every wanted label.
  "no_machine",
  // Every machine with the wanted labels is paused (listed in the step's `paused`).
  "machine_paused",
  // Every online, unpaused machine with the wanted labels that takes the job has all its slots in
  // use (listed in `full`).
  "machine_full",
  // Machines with the wanted labels exist, but none takes this job's starter: each is `only_me`
  // and someone else (or a bot, or a schedule) started the run (listed in `notShared`).
  "machine_not_shared",
  // GitHub refused a read the machine step needed (an owner's repo access, or the org's runners)
  // because the installation ran out of API calls, so machines sat the job out.
  "github_rate_limited",
  // `github` or a hosted provider's input named more than one label.
  "too_many_labels",
  // A hosted provider's input named a label that isn't that provider's (such as `depot` naming
  // `ubuntu-latest`), so its runner would never start.
  "not_provider_label",
  // A GitHub step with a minutes limit: the job's account is at or past the limit's % of its
  // included quota (#117).
  "minutes_limit",
  // A GitHub step with a minutes limit: under the limit, but fewer quota minutes are left than
  // about two hours of the account's recent burn, which billing's lag could use up (#117).
  "minutes_runway",
  // A step with a strict minutes limit: the usage it checks was never read, or its last read is
  // more than STALE_MINUTES_HOURS old, so the step passes the job on rather than guess (in the
  // step's `unknownMinutes`).
  "minutes_unknown",
  // A hosted provider's runner type that stopped picking up jobs: its last few jobs waited with no
  // runner, so the Router skips it until a trial job starts (apps/api/src/routing/provider-health.ts).
  "provider_unhealthy",
  // Every machine that fit kept failing its jobs before they got going (a full disk, or several
  // jobs in a row ending in "Set up job"), so the Router skips them until a trial job gets past
  // setup (apps/api/src/routing/machine-health.ts). In the step's `unhealthyMachines`.
  "machine_unhealthy",
  // A hosted provider step with a spend limit: the job's account has spent the limit on that
  // provider this month, at list prices.
  "spend_limit",
  // The relay set the provider to `auto` (or set a shape) and it has no runner as big as the job's
  // size (in the step's `vcpus`) on the job's platform (`platform`), such as GitHub-hosted past
  // 2 vCPU, or no runner on that platform at all.
  "no_size",
  // A provider whose plan caps how many jobs start per window (Boat): the workspace's connection
  // says a window has no starts left (in the step's `starts`), so the job would be paused.
  "start_limit",
  // A provider that holds jobs it won't run (Groundbox): the workspace's connection says the
  // account is held or suspended, at its own spend cap, or out of free minutes and credit (in the
  // step's `held`), so the job would wait there.
  "provider_held",
  // A hosted provider that can't run the job's repo: its GitHub App isn't installed on the job's
  // account, or a job of this repo it was sent waited a minute with no runner, so the Router moved
  // it (apps/api/src/routing/provider-takeover.ts) and skips the provider for the repo until a trial (in the step's
  // `access`).
  "provider_no_access",
  // Someone turned the step off for now in the runner order; it keeps its place and caps.
  "turned_off",
  // A sandbox provider (Modal) whose workspace pool already runs as many sandboxes as its
  // connection allows (in the step's `sandbox`). A later step takes the job; when none can, the
  // job waits on this provider for a free sandbox instead.
  "sandbox_full",
  // A provider RelayRunner asks for a runner through its API (the mock provider) said no while the
  // Router picked: it was full, couldn't serve the job, or didn't answer in 10 s (in the step's
  // `refused`). The job goes to the next step; when none takes it, the relay fails.
  "provider_refused",
  // The workspace passed its relay limit for the minute or the UTC day (in the step's `usage`), so
  // only a GitHub-hosted step in its runner order takes its jobs until the window resets.
  "usage_limit",
  // GitHub refused to start the job's account's GitHub-hosted jobs for billing (its included
  // minutes ran out and a failed payment, a missing payment method or its budget stops more), so
  // the Router skips GitHub until a trial job goes through or a new billing month starts
  // (apps/api/src/routing/github-refusals.ts; in the step's `githubRefused`).
  "github_refused",
  // The job's account used its included minutes and its GitHub budget, and the budget stops more, so
  // GitHub would refuse the job (in the step's `githubBudget`). GitHub still takes it when no other
  // step can.
  "github_budget_spent",
  // A hosted provider (Blacksmith) refused a job because the account is capped there (its spend
  // limit, used-up free minutes), so the Router skips that provider until a trial job goes through
  // (apps/api/src/routing/provider-spend-limits.ts; in the step's `providerSpendLimit`).
  "provider_spend_limit",
  // RelayRunner turned off this method of using the provider for now (Admin › Providers): its
  // subscription labels, a connected key, or the balance. The job goes to the next step.
  "method_disabled",
  // A step with a `maxWait`: several of the account's jobs on the provider had waited longer than
  // it for a runner (in the step's `backlog`). When no later step can take the job, this one does.
  "backed_up",
  // A step with a `maxRunning`: with this job, the account's unfinished jobs on the provider would
  // pass it (in the step's `running`). When no later step can take the job, this one does.
  "running_limit",
  // The provider said it couldn't start the job yet (in the step's `room`): its credit didn't cover
  // the job, or it had no machine of its size free. When no later step can take the job, this one
  // does, unless the account's whole credit wouldn't cover it.
  "provider_full",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/**
 * Why a skip moved a run further down the order than it would usually go, for the Router page's
 * routing outcomes, or null for a skip that only says how the job is set up (a step it didn't set
 * up, a public repo), which happens to every run of that job.
 */
export type MoveReason = "machines" | "limit" | "unhealthy" | "backlog";
export const MOVE_REASONS: Record<SkipReason, MoveReason | null> = {
  not_configured: null,
  public_repo: null,
  batch_relay: null,
  personal_account: null,
  no_machine: "machines",
  machine_paused: "machines",
  machine_full: "machines",
  machine_not_shared: null,
  github_rate_limited: "machines",
  too_many_labels: null,
  not_provider_label: null,
  minutes_limit: "limit",
  minutes_runway: "limit",
  minutes_unknown: "limit",
  provider_unhealthy: "unhealthy",
  machine_unhealthy: "machines",
  spend_limit: "limit",
  no_size: null,
  start_limit: "limit",
  provider_held: "limit",
  provider_no_access: "unhealthy",
  turned_off: null,
  usage_limit: "limit",
  sandbox_full: "limit",
  provider_refused: "limit",
  github_refused: "limit",
  github_budget_spent: "limit",
  provider_spend_limit: "limit",
  method_disabled: null,
  backed_up: "backlog",
  running_limit: "limit",
  provider_full: "limit",
};

// Why RelayRunner retried a job: its runner failed it, not its own steps.
export const RETRY_KINDS = [
  // The job ended in GitHub's "Set up job": its runner never got its steps going.
  "runner_start",
  // The connected machine running the job went offline while it ran.
  "machine_lost",
  // GitHub reported that it lost the runner, or that the runner was shut down mid-job.
  "runner_lost",
  // The job's machine ran out of disk. Always retried on a different runner first, whatever the
  // retry settings say about where.
  "disk_full",
  // The AI model was sure a re-run would pass (the retry_decision feature).
  "flaky",
  // A hosted provider didn't pick the job up within a minute, so RelayRunner ended it and re-ran
  // the relay, which picks another provider (apps/api/src/routing/provider-takeover.ts). Retried whatever the
  // retry settings say.
  "provider_missed",
  // A hosted provider (Blacksmith) refused the job because the account is capped there,
  // so RelayRunner re-ran the relay, which skips that provider
  // (apps/api/src/routing/refused-retries.ts). Re-run whatever the retry settings say.
  "provider_spend_limit",
  // GitHub refused to start a GitHub-hosted job for its account's billing, so RelayRunner re-ran the
  // relay, which skips GitHub (apps/api/src/routing/refused-retries.ts). Re-run whatever the retry
  // settings say.
  "github_refused",
] as const;
export type RetryKind = (typeof RETRY_KINDS)[number];

// A GitHub account's Actions minutes when a limited GitHub step looked at it.
export const MinutesUsage = z.object({
  account: z.string(),
  usedMinutes: z.number(),
  quotaMinutes: z.number(),
  // The step's limit, as a % of the quota.
  percent: z.number(),
  // The step's limit in minutes, when it was set that way.
  limitMinutes: z.number().optional(),
  burnRatePerHour: z.number().nullable(),
});
export type MinutesUsage = z.infer<typeof MinutesUsage>;

// github_budget_spent: the account's included minutes, and its GitHub budget for Actions in USD.
export const GitHubBudget = z.object({
  account: z.string(),
  usedMinutes: z.number(),
  quotaMinutes: z.number(),
  budgetUsd: z.number(),
});
export type GitHubBudget = z.infer<typeof GitHubBudget>;

// Whose minutes a strict limit couldn't go by (blank when they were never read), and when they were
// last read (ISO), if ever.
export const MinutesUnknown = z.object({ account: z.string(), readAt: z.string().nullable() });
export type MinutesUnknown = z.infer<typeof MinutesUnknown>;

// backed_up: how many of the account's jobs on the provider had waited longer than `minutes`.
export const Backlog = z.object({ jobs: z.number(), minutes: z.number() });
export type Backlog = z.infer<typeof Backlog>;

// running_limit: what the account's unfinished jobs on the provider used, what the job needed, and
// the step's `maxRunning`, all in `unit`. With `plan`, the limit is the provider's own on the account
// instead, and `used` is what the provider says is in use.
export const RunningLimit = z.object({
  used: z.number(),
  needs: z.number(),
  limit: z.number(),
  unit: z.enum(["vcpus", "jobs"]),
  plan: z.literal(true).optional(),
});
export type RunningLimit = z.infer<typeof RunningLimit>;

// provider_full: what the provider had no room in. For credit, what it sets aside to start the job,
// what was free, and that with what's set aside for running jobs, which is left out when the
// provider may start the job without it.
export const ProviderRoom = z.discriminatedUnion("cause", [
  z.object({
    cause: z.literal("credit"),
    needsUsd: z.number(),
    freeUsd: z.number(),
    totalUsd: z.number().optional(),
  }),
  z.object({ cause: z.literal("size") }),
]);
export type ProviderRoom = z.infer<typeof ProviderRoom>;

// start_limit: the window of the provider's plan that ran out of job starts, and its size.
export const StartWindow = z.enum(["minute", "hour", "day"]);
export type StartWindow = z.infer<typeof StartWindow>;
export const StartLimit = z.object({
  window: StartWindow,
  limit: z.number().nullable(),
});
export type StartLimit = z.infer<typeof StartLimit>;

// usage_limit: the workspace's relay limit it passed, per minute or per UTC day.
export const UsageWindow = z.enum(["minute", "day"]);
export type UsageWindow = z.infer<typeof UsageWindow>;
export const UsageOver = z.object({ window: UsageWindow, limit: z.number() });
export type UsageOver = z.infer<typeof UsageOver>;

// provider_held: why the provider would hold the job.
// - account_held, account_suspended: the provider says the account is held or suspended.
// - spend_cap: the account reached the daily or monthly spend cap set in the provider itself.
// - out_of_credit: on a free plan, with no free minutes or credit left.
// - no_credit: no credit left, on a provider without free minutes.
// - paused: someone paused the account's runners in the provider itself.
// - app_suspended: GitHub suspended the provider's app on the account.
// - size_needs_plan: the account's plan doesn't include runners of the job's size.
export const HeldReason = z.enum([
  "account_held",
  "account_suspended",
  "spend_cap",
  "out_of_credit",
  "no_credit",
  "paused",
  "app_suspended",
  "size_needs_plan",
]);
export type HeldReason = z.infer<typeof HeldReason>;
export const ProviderHeld = z.object({ reason: HeldReason });
export type ProviderHeld = z.infer<typeof ProviderHeld>;

// provider_no_access: why the provider can't run the job's repo.
// - not_installed: the provider's GitHub App isn't installed on the job's account.
// - missed: a job of this repo waited a minute there with no runner; `retryAt` is when the next
//   job may try it again.
// - slow: the provider runs this repo's jobs, but left one waiting 10 minutes without starting it.
export const ProviderAccess = z.object({
  cause: z.enum(["not_installed", "missed", "slow"]),
  retryAt: z.number().optional(),
});
export type ProviderAccess = z.infer<typeof ProviderAccess>;

// spend_limit: what the job's account spent on the provider this month, and the step's limit. With
// `once` the limit is a one-time limit, and the spend is everything since it was last reset.
export const SpendUsage = z.object({
  account: z.string(),
  spentUsd: z.number(),
  limitUsd: z.number(),
  once: z.boolean().optional(),
});
export type SpendUsage = z.infer<typeof SpendUsage>;

/**
 * A GitHub account that started a run or an attempt: `id` is GitHub's account id, which is what
 * matches it to a workspace member (members sign in with GitHub); null when GitHub didn't say.
 * Bots (`dependabot[bot]`) and people outside the workspace keep their login and match no one.
 */
export const GithubActor = z.object({ id: z.number().nullable(), login: z.string() });
export type GithubActor = z.infer<typeof GithubActor>;

// A machine that fit a job's labels but only runs its owner's jobs.
export const NotSharedMachine = z.object({ machine: z.string(), owner: z.string().nullable() });
export type NotSharedMachine = z.infer<typeof NotSharedMachine>;

// A machine that fit a job but had no free slot: `running` of its `slots` were in use, counting
// jobs about to start on it.
export const FullMachine = z.object({
  machine: z.string(),
  running: z.number(),
  slots: z.number(),
});
export type FullMachine = z.infer<typeof FullMachine>;

// A machine the Router skips because its jobs kept failing before they got going: its disk filled
// up (`disk_full`, from GitHub's annotations) or `failures` jobs in a row ended in "Set up job"
// (`setup_failed`). `retryAt` is when the next trial job may go.
export const MachineUnhealthy = z.object({
  machine: z.string(),
  cause: z.enum(["disk_full", "setup_failed"]),
  failures: z.number(),
  retryAt: z.number(),
});
export type MachineUnhealthy = z.infer<typeof MachineUnhealthy>;

/** How often a machine started failing its jobs like that since it was last fine for 3 days. */
export type RecentFailures = {
  cause: MachineUnhealthy["cause"];
  times: number;
  /** When the first of them was (epoch ms). */
  since: number;
  /** When a job last got past setup there, or null while it's skipped. */
  recoveredAt: number | null;
};

const relayInputsShape = () => byRunnerKey(() => z.array(z.string()).default([]));

/**
 * How a pick walked the workspace's runner order. `step` is the provider that took the job (null
 * when nothing fit), `skipped` the earlier steps in order with why (every step, with the one that
 * took the job marked `lastResort`, when it went to one the Router was skipping), and `notInOrder` the providers
 * the relay set that the order leaves out. The rest are the relay's inputs, one per provider; a
 * walk kept before a provider existed reads with no labels for it.
 */
export const RouteWalk = z.object({
  step: z.enum(RUNNER_KEYS).nullable(),
  skipped: z.array(
    z.object({
      key: z.enum(RUNNER_KEYS),
      // A Self-hosted step narrowed to personal or shared runners.
      runners: z.enum(MACHINE_RUNNERS).optional(),
      // Walks kept before other hosted providers say not_blacksmith_label.
      reason: z.preprocess(
        (reason) => (reason === "not_blacksmith_label" ? "not_provider_label" : reason),
        z.enum(SKIP_REASONS),
      ),
      // The step that took the job anyway, because no other step could.
      lastResort: z.literal(true).optional(),
      // machine_paused: the paused machines' names.
      paused: z.array(z.string()).optional(),
      // machine_not_shared: the machines that fit but only run their owner's jobs, with the
      // owner's name when known.
      notShared: z.array(NotSharedMachine).optional(),
      // machine_full: the machines that fit, each with its slots in use.
      full: z.array(FullMachine).optional(),
      // minutes_limit and minutes_runway: the job's GitHub account and its usage at the pick.
      minutes: MinutesUsage.optional(),
      // minutes_unknown: whose usage a strict limit couldn't go by, and when it was last read.
      unknownMinutes: MinutesUnknown.optional(),
      // spend_limit: the job's account's spend on the provider this month.
      spend: SpendUsage.optional(),
      // start_limit: the plan window with no job starts left.
      starts: StartLimit.optional(),
      // provider_held: why the provider would hold the job.
      held: ProviderHeld.optional(),
      // usage_limit: the workspace's relay limit it passed.
      usage: UsageOver.optional(),
      // sandbox_full: the sandboxes the workspace's pool runs, and its limit.
      sandbox: z.object({ running: z.number(), max: z.number() }).optional(),
      // provider_refused: what the provider's API answered, and the error code it named, if any.
      refused: z
        .object({
          outcome: z.enum([
            "full",
            "cannot_serve",
            "payment_required",
            "unauthorized",
            "no_answer",
            "failed",
            "balance_low",
          ]),
          code: z.string().optional(),
        })
        .optional(),
      // provider_no_access: why the provider can't run the job's repo.
      access: ProviderAccess.optional(),
      // github_refused: when GitHub first refused the account's jobs, and when the next trial goes.
      githubRefused: z.object({ at: z.number(), retryAt: z.number() }).optional(),
      // github_budget_spent: the account's minutes and budget at the pick.
      githubBudget: GitHubBudget.optional(),
      // provider_spend_limit: when the provider first refused a job for its spend limit, and when
      // the next trial goes.
      providerSpendLimit: z.object({ at: z.number(), retryAt: z.number() }).optional(),
      // provider_unhealthy: how many jobs in a row didn't start, and when the next trial goes.
      unhealthy: z.object({ misses: z.number(), retryAt: z.number() }).optional(),
      // backed_up: how many jobs had waited past the step's `maxWait`, and that wait.
      backlog: Backlog.optional(),
      // running_limit: what was in use on the provider, and the limit it reached.
      running: RunningLimit.optional(),
      // provider_full: what the provider had no room in.
      room: ProviderRoom.optional(),
      // machine_unhealthy: the machines that fit but keep failing jobs in setup.
      unhealthyMachines: z.array(MachineUnhealthy).optional(),
      // no_size: the job's size, in vCPUs, and the platform its relay's `os` and `arch` asked
      // for. Left out of a relay with no shape, which is Linux x64.
      vcpus: z.number().optional(),
      platform: z
        .enum(Object.keys(SHAPE_PLATFORM_NAMES) as [ShapePlatform, ...ShapePlatform[]])
        .optional(),
    }),
  ),
  notInOrder: z.array(z.enum(RUNNER_KEYS)),
  // The walk was the repo's own runner order, not the workspace's (#709).
  ownOrder: z.literal(true).optional(),
  // The router config the relay asked for with `router`. With no steps walked, the workspace had
  // no router config by that name.
  router: z.string().optional(),
  ...relayInputsShape(),
});
export type RouteWalk = z.infer<typeof RouteWalk>;

export const ActivityEvent = z.discriminatedUnion("type", [
  // A machine finished `relayrunner connect` enrollment and got its token. Actor: the user who
  // approved it.
  z.object({
    type: z.literal("machine.enrolled"),
    data: z.object({
      ...machineData,
      os: z.string().nullable(),
      arch: z.string().nullable(),
      // "github": a self-hosted runner added from GitHub (#159), not enrolled with the CLI.
      source: z.enum(["connect", "github"]).optional(),
    }),
  }),
  // The machine's CLI connected and said hello: it can take jobs.
  z.object({
    type: z.literal("machine.connected"),
    data: z.object({
      ...machineData,
      runnerVersion: z.string().nullable(),
      // Missing from events logged before the CLI reported its version.
      cliVersion: z.string().nullable().optional(),
    }),
  }),
  // The machine went offline: its CLI closed the connection (`closed`), it went quiet past the
  // heartbeat timeout (`timeout`, e.g. sleep or lost network), it was revoked (`revoked`), or it
  // broke the protocol (`error`). A newer connection replacing an older one logs nothing.
  z.object({
    type: z.literal("machine.disconnected"),
    data: z.object({ ...machineData, reason: z.enum(DISCONNECT_REASONS) }),
  }),
  // Someone paused the machine: it stays connected, but jobs skip it until it's resumed. Actor:
  // the user who paused it from the dashboard or through an agent, or none when its own CLI did
  // (`via`).
  z.object({
    type: z.literal("machine.paused"),
    data: z.object({ ...machineData, ...changeData }),
  }),
  // Someone resumed a paused machine, so jobs can route to it again. Actor as for machine.paused.
  z.object({
    type: z.literal("machine.resumed"),
    data: z.object({ ...machineData, ...changeData }),
  }),
  // The machine's owner changed whose jobs it takes. Actor: the owner. `via` is left out of
  // events from before it was recorded.
  z.object({
    type: z.literal("machine.sharing_changed"),
    data: z.object({
      ...machineData,
      sharing: z.enum(MACHINE_SHARING),
      ...changeData,
      via: changeData.via.optional(),
    }),
  }),
  // The machine's owner put it in this workspace, or took it out (#363): it takes jobs here, or
  // stops. Actor: the owner.
  z.object({ type: z.literal("machine.workspace_added"), data: z.object(machineData) }),
  z.object({ type: z.literal("machine.workspace_removed"), data: z.object(machineData) }),
  // Someone removed the machine from the workspace. Actor: that user.
  z.object({
    type: z.literal("machine.revoked"),
    data: z.object({ ...machineData, source: z.enum(["connect", "github"]).optional() }),
  }),
  // Someone changed a routing setting on the Router page or through an agent (`via`). Each holds the
  // new value. Actor: that person.
  // The workspace's runner order, one repo's own (`repository`, #709), or a router config's (`router`).
  z.object({
    type: z.literal("settings.runner_order"),
    data: z.object({
      ...changeData,
      steps: z.array(runnerStepSchema),
      repository: z.string().optional(),
      router: z.string().optional(),
    }),
  }),
  // A repo went back to the workspace's runner order (`repository`), or a router config went (`router`).
  z.object({
    type: z.literal("settings.runner_order_removed"),
    data: z.object({
      ...changeData,
      repository: z.string().optional(),
      router: z.string().optional(),
    }),
  }),
  // A router config got another name: `router` now, `from` before.
  z.object({
    type: z.literal("settings.router_renamed"),
    data: z.object({ ...changeData, router: z.string(), from: z.string() }),
  }),
  // Jobs whose relay names no router use `router` now, and used `from` before.
  z.object({
    type: z.literal("settings.default_router"),
    data: z.object({ ...changeData, router: z.string(), from: z.string() }),
  }),
  // The size, in vCPUs, of auto jobs with no size of their own.
  z.object({
    type: z.literal("settings.auto_size"),
    data: z.object({ ...changeData, size: z.number() }),
  }),
  // One auto job's size and the provider it tries first; null is back to the default.
  z.object({
    type: z.literal("settings.job_size"),
    data: z.object({
      ...changeData,
      repository: z.string(),
      workflow: z.string().nullable(),
      job: z.string(),
      size: z.number().nullable(),
      first: z.enum(RUNNER_KEYS).nullable(),
    }),
  }),
  // One job's type on Performance › Job types; null is back to its name or AI.
  z.object({
    type: z.literal("settings.job_type"),
    data: z.object({
      ...changeData,
      repository: z.string(),
      workflow: z.string().nullable(),
      job: z.string(),
      jobType: z.string().nullable(),
    }),
  }),
  z.object({
    type: z.literal("settings.retries"),
    data: z.object({ ...changeData, ...retrySettingsSchema.shape }),
  }),
  z.object({
    type: z.literal("settings.ai"),
    data: z.object({ ...changeData, enabled: z.boolean() }),
  }),
  // An owner or admin started a provider's one-time limit over (a spend limit with `once`): what
  // the account had spent against it, in dollars, stops counting.
  z.object({
    type: z.literal("settings.provider_spend_reset"),
    data: z.object({ ...changeData, provider: z.string(), previousUsd: z.number() }),
  }),
  // The day of the month a provider's free minutes and monthly spend limit reset on, 1 to 31.
  z.object({
    type: z.literal("settings.provider_reset_day"),
    data: z.object({ ...changeData, provider: z.string(), day: z.number() }),
  }),
  // An owner or admin disconnected a runner cloud: its steps left the runner orders named
  // (null is the workspace's own), `firstJobs` auto jobs stopped trying it first, and `account`
  // says whether a token or sign-in was deleted. Past jobs and synced usage stay.
  z.object({
    type: z.literal("settings.provider_disconnected"),
    data: z.object({
      ...changeData,
      provider: z.string(),
      // The workspace's order (null) and repos' own, by repository.
      orders: z.array(z.string().nullable()),
      // Router configs, by name.
      routers: z.array(z.string()).optional(),
      firstJobs: z.number(),
      account: z.boolean(),
    }),
  }),
  // Whether the Router skips hosted runner types that stop picking up jobs.
  z.object({
    type: z.literal("settings.skip_unhealthy"),
    data: z.object({ ...changeData, enabled: z.boolean() }),
  }),
  // Whether the org's GitHub enterprise is on a trial, which includes fewer Actions minutes.
  z.object({
    type: z.literal("settings.enterprise_trial"),
    data: z.object({ ...changeData, enabled: z.boolean() }),
  }),
  // The GitHub account's included Actions minutes a month, or null for the plan's usual number.
  z.object({
    type: z.literal("settings.included_minutes"),
    data: z.object({ ...changeData, minutes: z.number().nullable() }),
  }),
  // Someone let their own agent change settings in this workspace, or stopped it (Settings →
  // Agents). `client` is the agent's app as it registered itself, such as "Claude Code".
  z.object({
    type: z.literal("settings.agent_writes"),
    data: z.object({ ...changeData, client: z.string(), enabled: z.boolean() }),
  }),
  // An owner or admin trusted an agent platform whose agents sign in without a person (Settings →
  // Agents). `client` is the name it was given, `issuer` the URL its grants are signed by.
  z.object({
    type: z.literal("settings.agent_platform"),
    data: z.object({ ...changeData, client: z.string(), issuer: z.string() }),
  }),
  // An owner or admin deleted the answers AI saved (Settings → General).
  z.object({
    type: z.literal("settings.ai_answers_deleted"),
    data: z.object(changeData),
  }),
  // Which finished jobs' logs go to the workspace's telemetry endpoint (Settings → Telemetry).
  z.object({
    type: z.literal("settings.job_logs"),
    data: z.object({ ...changeData, logs: z.enum(JOB_LOG_CHOICES) }),
  }),
  // Which finished jobs' logs go to the workspace's bucket (Settings → Telemetry).
  z.object({
    type: z.literal("settings.log_bucket"),
    data: z.object({ ...changeData, logs: z.enum(JOB_LOG_CHOICES) }),
  }),
  // Where the workspace's telemetry endpoint or log bucket sends to changed (`place`: the
  // endpoint's host or the bucket's name in `name`), or its credentials did (`key`: the endpoint's
  // headers or the bucket's access key).
  z.object({
    type: z.literal("settings.log_destination"),
    data: z.object({
      ...changeData,
      target: z.enum(["endpoint", "bucket"]),
      change: z.enum(["place", "key"]),
      name: z.string(),
    }),
  }),
  // A chat the workspace posts its alerts to (Settings → Notifications). Its bot token or webhook is
  // never recorded.
  z.object({
    type: z.literal("settings.chat_channel"),
    data: z.object({
      ...changeData,
      chat: z.enum(["telegram", "slack", "discord"]),
      change: z.enum(["added", "alerts", "paused", "resumed", "removed"]),
    }),
  }),
  // An owner or admin of a provider's own workspace changed its listing on the Provider page: its
  // text and links, its compliance details, its price file (set or removed), or took it off the
  // Providers page.
  z.object({
    type: z.literal("settings.provider_listing"),
    data: z.object({
      ...changeData,
      provider: z.string(),
      change: z.enum([
        "listing",
        "compliance",
        "price_file",
        "price_file_removed",
        "hidden",
        "api",
      ]),
    }),
  }),
  // An owner or admin connected a provider account (a pasted token or a sign-in), replaced its
  // token, or removed it (Providers, Settings → Modal). The token itself is never recorded.
  z.object({
    type: z.literal("settings.provider_connection"),
    data: z.object({
      ...changeData,
      provider: z.string(),
      change: z.enum(["connected", "replaced", "removed"]),
    }),
  }),
  // Someone left the workspace (`left`): their GitHub sign-in can no longer see its installation
  // (#317). Actor: them. Older rows may also be an owner or admin removing them (`left: false`).
  z.object({
    type: z.literal("member.removed"),
    data: z.object({ memberName: z.string(), left: z.boolean() }),
  }),
  // Someone joined: their GitHub sign-in can now see the workspace's installation (#317). Actor:
  // the new member.
  z.object({
    type: z.literal("member.joined"),
    data: z.object({ name: z.string(), email: z.string(), role: z.string() }),
  }),
  // RelayRunner routed a job (a job in a run with a `runs-on: relayrunner` pick). Its row shows the
  // job's live state, so there is one event per job, not one per status change.
  z.object({ type: z.literal("job.routed"), data: z.object({}) }),
  // A relay failed fast because nothing in the runner order could take its run, so the job that
  // needed it never started. `reason` is the message the relay failed with on GitHub. `walk` is
  // null when the pick stopped before the order (e.g. RelayRunner can't see the repo).
  z.object({
    type: z.literal("job.unroutable"),
    data: z.object({
      repository: z.string(),
      runId: z.number(),
      runAttempt: z.number(),
      workflow: z.string().nullable(),
      // The relay job's name, e.g. "relay".
      job: z.string().nullable(),
      reason: z.string(),
      walk: RouteWalk.nullable(),
      // Who started the run (github.actor) and this attempt (github.triggering_actor). Missing on
      // entries logged before #241.
      startedBy: GithubActor.nullable().optional(),
      triggeredBy: GithubActor.nullable().optional(),
    }),
  }),
  // RelayRunner re-ran a job whose runner failed it (apps/api/src/routing/retries.ts): the job's relay was re-run
  // once the run finished, so the relay picked again and the job ran in the next attempt. Logged on
  // the failed job. `kind` is what went wrong, `runner` where the retry was set to go, and
  // `failedOn` the runner label or machine the job failed on.
  z.object({
    type: z.literal("job.retried"),
    data: z.object({
      repository: z.string(),
      runId: z.number(),
      runAttempt: z.number(),
      workflow: z.string().nullable(),
      job: z.string(),
      kind: z.enum(RETRY_KINDS),
      runner: z.enum(RETRY_RUNNERS),
      failedOn: z.string().nullable(),
    }),
  }),
  // GitHub failed a run without starting a matrix the relay routed with `count`, which it does when
  // the matrix has more legs than `count` (apps/api/src/routing/unstarted-matrix.ts). `jobs` are the
  // matrices by their name in the relay's `jobs`, with the `count` each had.
  z.object({
    type: z.literal("job.matrix_unstarted"),
    data: z.object({
      repository: z.string(),
      repositoryId: z.number(),
      runId: z.number(),
      runAttempt: z.number(),
      workflow: z.string().nullable(),
      workflowPath: z.string().nullable(),
      jobs: z.array(z.object({ name: z.string(), count: z.number() })),
      // When the relay picked their runners, in ms. A later pick of the job means it ran again.
      routedAt: z.number(),
    }),
  }),
  // GitHub billed Actions overage for a connected account this cycle: its usage went past the
  // included quota (#117). Logged once per account per billing cycle, by the billing poll.
  // `netAmount` is the USD billed so far when the poll first saw it.
  z.object({
    type: z.literal("minutes.overage"),
    data: z.object({
      account: z.string(),
      installationId: z.number(),
      cycleStart: z.string(),
      netAmount: z.number(),
    }),
  }),
  // A free check ran with no Actions runner, so it stands in for an Actions job that would have
  // billed a minute: one of the GitHub App's pull request check runs, "PR title" or "PR
  // description" (apps/api/src/checks/pull-request-checks.ts), or one lint run in the Checks App's
  // container (src/durable-objects/lint-runner.ts), from a pull request push or a native
  // `checks/lint` job. `check` is the check's name ("PR title", "PR description", "Lint"); `url`
  // the check run's page on GitHub, null for lint, which posts a run per tool. `pullRequest` is null for a lint run with no
  // pull request (a native job or a re-run), which then names its commit.
  z.object({
    type: z.literal("check.completed"),
    data: z.object({
      check: z.string(),
      repository: z.string(),
      repositoryId: z.number(),
      pullRequest: z.number().nullable(),
      headSha: z.string(),
      conclusion: z.enum(["success", "failure"]),
      url: z.string().nullable(),
    }),
  }),
]);

export type ActivityEvent = z.infer<typeof ActivityEvent>;
export type ActivityEventType = ActivityEvent["type"];

/** The Activity page's filters: the part of the type before the dot. */
export const ACTIVITY_FILTERS = ["job", "check", "machine", "member", "settings"] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];

/**
 * How a job or check ended, for the Activity page's result filter. `failed` takes in timed-out
 * jobs and runs that couldn't route; `running` is a job that hasn't finished.
 */
export const ACTIVITY_RESULTS = ["passed", "failed", "cancelled", "skipped", "running"] as const;
export type ActivityResult = (typeof ACTIVITY_RESULTS)[number];
