import type { ShapePlatform } from "@relayrunner/providers";
import {
  byRunnerKey,
  isFreeMinutesProvider,
  type MachineRunners,
  machineRunnersOf,
  orderMachineRunners,
  preferFirst,
  queuesJobs,
  type RelayInputs,
  type RunnerKey,
  type RunningMax,
  unknownRouterText,
  usualFreeMinutes,
} from "@relayrunner/runner-order";
import { Recent } from "../recent.ts";
import { accountUsage } from "../providers/minutes/actions-billing.ts";
import { accountSpend } from "../providers/prices/provider-spend.ts";
import {
  balanceTestProvider,
  resolveRunnerOrder,
  routerConfigOrder,
} from "../routing/runner-orders.ts";
import {
  blacksmithMinutes,
  type BlacksmithMinutes,
} from "../providers/minutes/blacksmith-minutes.ts";
import { spendMinutes, type SpendMinutes } from "../providers/minutes/spend-minutes.ts";
import { ProviderAccounts } from "../providers/limits/accounts.ts";
import type { AccountLimits } from "../providers/limits/types.ts";
import { AppObject } from "./app-object.ts";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import { OUTLAST_MS, outlastOverload, retryRepeatable, withoutOutlasting } from "../db/retry.ts";
import type { QueueEntry } from "@relayrunner/machine-protocol";
import { GitHubRateLimitError } from "../github/github-api.ts";
import {
  appInstallationToken,
  installationTokenWithExpiry,
  orgAppSlugs,
} from "../github/github-app.ts";
import type { SharedTokenAnswer } from "../github/workspace-token.ts";
import { userCanReadRepo } from "../github/repos-api.ts";
import {
  addRunnerLabels,
  listRunners,
  type GitHubRunner,
  type RunnerScope,
} from "../github/runners-api.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { inWorkspace } from "../machines/machines.ts";
import { runStartersForJobs } from "../ingest/job-starters.ts";
import { clearJobMachine, setJobMachine, startedJobStatus } from "../ingest/jobs.ts";
import { findRepo } from "../github/repositories.ts";
import { jobName } from "../reports/run-job.ts";
import {
  cleared,
  healthGate,
  healthId,
  updateHealth,
  type JobSignal,
  type LabelHealth,
  type StalledRunner,
  stalledRunners,
} from "../routing/provider-health.ts";
import { earlierPick, jobKey } from "../routing/route-decisions.ts";
import {
  afterJob,
  machineGate,
  unhealthyOf,
  type MachineHealth,
  type MachineOutcome,
  type MachineUnhealthy,
} from "../routing/machine-health.ts";
import { recordOutcomes } from "../operator/health-issues.ts";
import { ROUTING_PAUSED_TEXT, routingOrder } from "../operator/routing-pause.ts";
import {
  countRelay,
  countRouted,
  limitedOrder,
  overLimit,
  overSoftLimit,
  type UsageCount,
  type UsageLimits,
  usageLimits,
} from "../routing/usage-limits.ts";
import { usageLimitOutcome } from "../alerts/usage-issues.ts";
import { enqueueOperatorPing } from "../operator/ping-queue.ts";
import { machineIssue, updateMachineCause } from "../operator/machine-issues.ts";

/** A machine the Router skips, as the Runners page shows it beside the machine's own name. */
export type UnhealthyMachine = Omit<MachineUnhealthy, "machine">;
import { missedRelay, type RetryPick } from "../routing/retries.ts";
import {
  ADDED_CHECK_MS,
  MAX_END_TRIES,
  MAX_REQUEUES,
  NO_MACHINE_GIVE_UP_MS,
  NOT_STARTED_MS,
  isStrandedRunner,
  jobStillQueued,
  type StrandedReason,
  strandedJobName,
} from "../routing/stranded-jobs.ts";
import { isWorkspaceFlagOn } from "../flags.ts";
import { addLogContext, log as baseLog, logDispatch, withLogContext } from "../log.ts";
import { traced } from "../tracing.ts";
import { isTransientOverRpc } from "../transient.ts";
import { providersOfAppSlugs, type HostedProviderId } from "@relayrunner/providers";
import { balanceStepProviders } from "@relayrunner/providers/catalog";
import {
  BALANCE_KEY,
  isSandboxProvider,
  leaseCpus,
  type SandboxProviderId,
  sandboxLabel,
} from "@relayrunner/providers/sandbox";
import { SANDBOX_TIMEOUT_MS } from "../routing/sandbox-runner.ts";
import { apiProviderPick, ProviderBackoff } from "../routing/api-provider-pick.ts";
import { holdFits } from "../holds.ts";
import {
  claimedByQueued,
  type IdleAdded,
  othersQueuedOn,
  queuedJobs,
} from "../routing/queued-jobs.ts";
import {
  backlogOn,
  type QueuedOnProvider,
  queuedOnProviders,
} from "../routing/provider-backlog.ts";
import {
  accountCheck,
  type CountedJobs,
  RunningRoom,
  stepCheck,
} from "../routing/running-limits.ts";
import { FULL_WAIT_MS } from "../routing/modal-runner.ts";
import {
  freeOnGitHub,
  type Refusal,
  noteRefusal,
  type RefusedWindow,
  refusalGate,
  refusedOrder,
  budgetSpent,
  budgetSpentOrder,
} from "../routing/github-refusals.ts";
import { SPEND_LIMIT_PROVIDERS, spendLimitedOrder } from "../routing/provider-spend-limits.ts";
import { methodDisabledOrder } from "../routing/provider-methods.ts";
import { loadCatalog } from "../providers/catalog/provider-catalog.ts";
import { cycleStart } from "../providers/minutes/actions-billing.ts";
import { sandboxAdapter } from "../sandboxes/index.ts";
import { addWait, longWaits, type WaitDays } from "../routing/long-waits.ts";
import { leaveInLine, type LineJob, lineJobs, tookRepoJob } from "../routing/provider-line.ts";
import { type GitHubBudget, type ProviderAccess, unhealthyCauseText } from "@relayrunner/activity";
import {
  APP_CHECKED,
  APPS_TTL_MS,
  MAX_TAKEOVER_ATTEMPT,
  missed,
  missGate,
  pickupEnds,
  SEEN_TTL_MS,
  seenId,
  stillMissing,
  missId,
  type RepoMiss,
} from "../routing/provider-takeover.ts";
import {
  addedRunnerScope,
  fetchGroupAccess,
  isPoolLabel,
  matchLabels,
  poolLabel,
  parseStoredLabels,
  runnerStatus,
  runnerListKey,
  scopeKey,
  type GroupAccess,
} from "../github/github-runners.ts";
import { routeIdFromLabels, routeLabel } from "../routing/labels.ts";
import { poolIdFromLabel } from "../runner-pools/label.ts";
import { pickRunnerPool } from "../runner-pools/pick.ts";
import { releasePool } from "../runner-pools/reservations.ts";
import {
  NO_RUNNER,
  admits,
  canClaim,
  chooseAndHold,
  chooseMachine,
  decideRoute,
  exceedsAccount,
  fits as fitsLabels,
  hasLabels,
  hasLaterStep,
  fullMachines,
  queueTarget,
  readyMachines,
  retryOrder,
  heldSlots,
  holdsMachine,
  isolatedLabels,
  machineCpus,
  machineLabels,
  machineWant,
  mayReroute,
  runsIsolated,
  lastPicked,
  needsOwnerAccess,
  newRouteId,
  topSkip,
  unavailableMachines,
  waitingDecision,
  waitingLine,
  waitsForMachine,
  ROUTE_TTL_MS,
  type Candidate,
  type FreeMinutesCheck,
  type SandboxPick,
  type HeldSlots,
  type JobStarters,
  type MachinePick,
  type ProviderRefusal,
  type SkippedStep,
  type QueuedJob,
  type Rerun,
  type Route,
  type RouteDecision,
  type Waiting,
} from "../routing/routing.ts";

// The relay's inputs (RelayInputs): labels a machine must all have (`machine`), the GitHub-hosted
// label (`github`), and each hosted provider's label. Empty: don't use that provider.
export interface PickedJob extends JobStarters, RelayInputs {
  workspaceId: string;
  installationId: number;
  repositoryId: number;
  repo: string;
  runId: number;
  // Public repos never go to a machine: anyone could run code on it with a pull request.
  private: boolean;
  // startedBy, triggeredBy and runAttempt (JobStarters): who started the run and this attempt, and
  // which attempt it is. A machine that's `only_me` takes the job when its owner started the run:
  // on the first attempt, only when its owner started that attempt too (admits).
  // Set when this attempt is an automatic retry (src/routing/retries.ts): where the job failed and where
  // the retry should go.
  retry?: RetryPick | null;
  // An auto relay's size in vCPUs and the provider the Router page put first for the job
  // (src/routing/auto-jobs.ts).
  size?: number;
  first?: RunnerKey | null;
  // A shaped relay's platform and `cpus` input (RouteRequest).
  platform?: ShapePlatform;
  cpus?: number;
  // The router config the relay asked for (RouteRequest.router).
  router?: string;
  // Only this kind of machine may take the job: set on a job that waits for (or is re-run on) a
  // Self-hosted step narrowed to personal or shared runners, so it keeps to that step's machines.
  machineRunners?: MachineRunners;
  // One job of a relay that routes several (RouteRequest.batch), and a leg after its first, which
  // doesn't count toward relay limits again (RouteRequest.uncounted).
  batch?: true;
  uncounted?: true;
  // The id (newRouteId) of whatever the pick takes for the job: a route, a place in line, or a
  // sandbox's or lease's label. The caller makes it, so asking again (Router.route) takes the same one.
  routeId?: string;
}

// A pick the Router was asked for, by its routeId, for a caller that lost the answer and asks again.
// Written once its relay is counted, and again with the decision. Kept longer than any caller goes
// on asking.
const ASKED_KEY = "asked:";
const ASKED_TTL_MS = OUTLAST_MS + 2 * 60_000;
interface Asked {
  at: number;
  decision?: RouteDecision;
}

const ROUTE_KEY = "route:";
// Jobs waiting for a machine slot (Router.wait), by the route id their pick answered.
const WAIT_KEY = "wait:";
// Which waiting jobs each machine was last told wait on it (tellWaiting): the jobs, or a count
// from before the Router said which.
const WAITING_TOLD_KEY = "waiting-told";
interface WaitingTold {
  workspaceId: string;
  machines: Record<string, QueueEntry[] | number>;
}
// How often the Router looks for a free slot while jobs wait. A machine finishing a job also
// wakes it (release).
const WAIT_POLL_MS = 10_000;
// How long a job given a machine counts as on its way there before the orphaned job sweep asks the
// machine's object (Router.holds). Outlasts the retries of the webhook that hands it over.
const HAND_OFF_MS = 35 * 60_000;

/** How many jobs Router.line answers. The email only words the newest reason for each step. */
const LINE_MAX = 50;

/** A job in line, as Router.line answers it. */
export type LineEntry = { repo: string; passed?: SkippedStep[] };

interface WaitingJob extends Waiting {
  job: PickedJob;
  // How many times the job went back in line after a machine didn't start it (requeueSent).
  requeues?: number;
  // The machine it was last sent to, tried last.
  avoid?: string;
  // The steps of the runner order that couldn't take it either when it was picked, for the email about
  // long waits (src/alerts/long-waits.ts). Left out for a re-run and a job sent back in line.
  passed?: SkippedStep[];
  // Since when no machine that could take it has been online (drain).
  noMachineSince?: number;
  // Jobs on the label that ended before any queued on it, so there may be nothing to run
  // (dropWaiting). It takes no machine until another job queues on it.
  parked?: number[];
  // The job's name and workflow once its `queued` webhook said which job it is, for the queue its
  // machines show (tellWaiting).
  name?: string;
  workflow?: string;
}
// A route as the Router keeps it. A route to a connected machine keeps the job its pick was for,
// so the job can go back in line if it never starts on the machine (requeue, requeueSent).
interface StoredRoute extends Route {
  job?: PickedJob;
  requeues?: number;
  unstarted?: Unstarted;
}
// One time a route's job was given to a machine: a job back in line gets a new route under its old id.
type Dispatched = Pick<Route, "machineId" | "createdAt">;
const sameDispatch = (a: Dispatched, b: Dispatched) =>
  a.machineId === b.machineId && a.createdAt === b.createdAt;
// On a route to runners added from GitHub: what decides when its job stops waiting for them
// (Router.checkAdded).
interface Unstarted {
  // The attempt its relay answered.
  runAttempt: number;
  // The job is on one idle runner's own label, and a later step could have taken it.
  fallback: boolean;
  // When the job queued on the label, when it's next checked, and since when no runner that could
  // take it has been online.
  queuedAt?: number;
  checkAt?: number;
  offlineSince?: number;
  // On a pool label: where its runners are registered.
  scopes?: RunnerScope[];
  // How many times StrandedJob was sent to end it.
  tries?: number;
}
// A label added runners share (poolRunners), and where they're registered.
interface Pool {
  label: string;
  scopes: RunnerScope[];
}
// How long takeovers share a read of the account's jobs in line.
const LINE_TTL_MS = 15_000;
// Each hosted provider runner type's health (src/routing/provider-health.ts), by healthId.
const HEALTH_KEY = "health:";
// Each hosted provider that missed a job of a repo (src/routing/provider-takeover.ts), by missId.
const MISS_KEY = "miss:";
const SEEN_KEY = "seen:";
// Each provider's long waits by day (src/routing/long-waits.ts), by its key.
const LONG_WAIT_KEY = "long-wait:";
// Each machine whose jobs keep failing in setup (src/routing/machine-health.ts), by machine id.
const MACHINE_HEALTH_KEY = "machine-health:";
// Each GitHub account GitHub refuses GitHub-hosted jobs for (src/routing/github-refusals.ts), by
// installation id.
const refusedKey = (installationId: number) => `github-refused:${installationId}`;
const NO_REFUSAL = { gate: "ok" as const, state: undefined };
// Each hosted provider refusing the workspace's jobs for the spend limit set there
// (src/routing/provider-spend-limits.ts), by provider. Same state and timers as GitHub's refusal.
const spendLimitKey = (key: string) => `spend-limited:${key}`;

// How long a GitHub org's runner group access is reused before it's read again. Groups change
// rarely and take a few calls to read.
const GROUP_ACCESS_TTL_MS = 5 * 60_000;
// How long a machine owner's read access to a repo is reused before GitHub is asked again.
const OWNER_ACCESS_TTL_MS = 10 * 60_000;
// How long a pick reuses an account's provider spend for spend limits.
const SPEND_TTL_MS = 60_000;
// How long a pick reuses the account's queued jobs, for steps with a `maxWait`. Waits are counted in
// minutes, so a burst of picks can share one read.
const BACKLOG_TTL_MS = 30_000;
const LIMITS_TTL_MS = 60_000;
// This object's relay count (UsageCount).
const USAGE_KEY = "usage";
// A sandbox the Router sent a job to (Router.sandboxPick), by the job's label, until its runner
// says it ended. Counts against the workspace's pool for at most the sandbox's own lifetime plus
// how long a start waits for a full pool, plus a margin.
const SANDBOX_KEY = "sandbox:";
const SANDBOX_HOLD_MS = SANDBOX_TIMEOUT_MS + FULL_WAIT_MS + 5 * 60_000;
interface SandboxHold {
  provider: SandboxProviderId;
  at: number;
}
// How long the dashboard reuses an org's (or repo's) runner list (status, busy, labels).
const RUNNER_LIST_TTL_MS = 30_000;
// How old a runner list a pick accepts, so a push that starts many runs at once asks GitHub once
// rather than once per run. Short, since a runner's busy status decides whether it gets the job.
const PICK_RUNNER_LIST_TTL_MS = 5_000;
// How long the scan of an account's private repos for runners to add is reused. The Runners page
// and the Add runners dialog share it; the dialog's Rescan reads it fresh.
const FOUND_LIST_TTL_MS = 10 * 60_000;

// The provider's own label a pick sent its job to, or null. Machines and sandboxes, and hosted
// runners leased on a label made for the job, keep counts of their own.
function providerLabel(job: PickedJob, decision: RouteDecision): string | null {
  if (decision.runner === null || !decision.step || !queuesJobs(decision.step)) return null;
  return job[decision.step][0] === decision.runner ? decision.runner : null;
}

// A route to a pool label (poolRunners) rather than one runner's own label.
const onPool = (route: Route) =>
  route.routingLabel !== undefined && isPoolLabel(route.routingLabel);

/** An added runner as GitHub listed it, and where it's registered. */
type ListedRunner = { runner: GitHubRunner; scope: RunnerScope };

/** A runner list as GitHub answered it, and when (epoch ms). */
export type RunnerList = { runners: GitHubRunner[]; checkedAt: number };

// One per workspace, addressed by workspace id. Decides where each picked job's run goes and
// keeps the routes it hands out (src/routing/routing.ts), so the job queued on a route's label can find
// its machine.
export class Router extends AppObject {
  // Every line says which workspace's Router wrote it: the object is named by the workspace id.
  private get log() {
    return baseLog.with({ workspaceId: this.ctx.id?.name });
  }

  // What GitHub said, kept in memory while the object is awake: runner group access by
  // installation id, each org's or repo's runner list by `<installation>:<scope key>`, and whether
  // a machine owner can read a repo by `<installation>:<repo id>:<owner GitHub id>`. Also each
  // account's provider spend this month by `<installation>:<provider>`, so a burst of jobs doesn't
  // read D1 for every pick.
  private groupAccess = new Recent<number, Map<number, GroupAccess>>();
  private runnerLists = new Recent<string, RunnerList>();
  private ownerAccess = new Recent<string, boolean>();
  private skipSetting = new Recent<string, boolean>();
  private spend = new Recent<string, { account: string; spentUsd: number }>();
  // Each pool label being added to its runners now (poolRunners).
  private labelling = new Map<string, Promise<boolean>>();
  private freeMinutes = new Recent<string, BlacksmithMinutes>();
  private githubBudgets = new Recent<number, GitHubBudget | null>();
  // Checklane's and Jog's free minutes, by `<installation>:<provider>`.
  private spendMinutes = new Recent<string, SpendMinutes>();
  // The accounts of the providers in src/providers/limits.
  private accounts = new ProviderAccounts(this.env, this.ctx.storage);
  // The hosted providers whose GitHub App is installed on an org, by installation id; null when
  // GitHub couldn't say.
  private providerApps = new Recent<number, HostedProviderId[] | null>(1_000);
  // Each account's jobs waiting for a runner, by installation id, for steps with a `maxWait`.
  private queuedJobs = new Recent<number, QueuedOnProvider[]>(1_000);
  // Each account's jobs that say how a provider's line moves, by installation id.
  private lineJobs = new Recent<number, LineJob[]>(10);
  // What the workspace's jobs use of each provider, for steps with a `maxRunning`.
  private runningRoom = new RunningRoom(this.ctx.storage);
  // The workspace's relay limits (src/routing/usage-limits.ts), read at most once a minute, and
  // its relay count, read from storage once per wake.
  private limits = new Recent<string, UsageLimits>(1);
  // API providers that keep failing to answer get a rest before the next pick asks again.
  private providerBackoff = new ProviderBackoff();
  private count: UsageCount | undefined;
  // Picks being answered now, by routeId, and when old ASKED_KEY entries were last cleared out.
  private answering = new Recent<string, RouteDecision>();
  private askedClearedAt = 0;

  /**
   * The installation's GitHub token, shared by every pick, takeover and machine job of the
   * workspace (src/github/workspace-token.ts). Held in this object's memory, never in storage,
   * and reused until 5 minutes before it expires. A refusal for the App's token limit comes back as
   * an answer, since an error's class doesn't survive the call.
   */
  async installationToken(installationId: number): Promise<SharedTokenAnswer> {
    try {
      return await installationTokenWithExpiry(this.env, installationId);
    } catch (error) {
      if (!(error instanceof GitHubRateLimitError)) throw error;
      return {
        rateLimited: true,
        retryAfter: error.retryAfter,
        message: error.message,
      };
    }
  }

  /**
   * An org's (or repo's) self-hosted runners for the dashboard's Runners and Router pages, reused
   * for RUNNER_LIST_TTL_MS so the pages' refreshes don't each ask GitHub, with when GitHub was
   * asked (epoch ms). Null when GitHub can't be asked.
   */
  async githubRunners(
    installationId: number,
    scope: RunnerScope,
    maxAge = RUNNER_LIST_TTL_MS,
  ): Promise<RunnerList | null> {
    try {
      return await this.checkedRunnerList(maxAge, installationId, scope);
    } catch (error) {
      this.log.warn("github.runners_unavailable", "github runners unavailable", {
        installationId,
        scope: scopeKey(scope),
        error,
      });
      return null;
    }
  }

  /**
   * The runner lists of several scopes, such as each of an account's private repos, for finding
   * runners to add. Reused for FOUND_LIST_TTL_MS unless `fresh`. Null for a list GitHub refused.
   */
  githubRunnerLists(installationId: number, scopes: RunnerScope[], { fresh = false } = {}) {
    const maxAge = fresh ? 0 : FOUND_LIST_TTL_MS;
    return Promise.all(
      scopes.map(async (scope) => {
        const list = await this.githubRunners(installationId, scope, maxAge);
        return list?.runners ?? null;
      }),
    );
  }

  // An org's or repo's runner list, no older than `maxAge`. The dashboard and picks share one copy.
  private checkedRunnerList(
    maxAge: number,
    installationId: number,
    scope: RunnerScope,
  ): Promise<RunnerList> {
    return this.runnerLists.get(runnerListKey(installationId, scope), maxAge, async () => ({
      runners: await listRunners(await appInstallationToken(this.env, installationId), scope),
      checkedAt: Date.now(),
    }));
  }

  private async runnerList(maxAge: number, installationId: number, scope: RunnerScope) {
    return (await this.checkedRunnerList(maxAge, installationId, scope)).runners;
  }

  /**
   * Whether a machine's owner can read the job's repo, as the job's installation sees it. Reused
   * for OWNER_ACCESS_TTL_MS. No owner, or GitHub can't be asked: no, and the machine sits this job
   * out (nothing is cached, so the next pick asks again). `rate_limited` when GitHub refused for
   * the installation's API limit, so the pick can say why.
   */
  private async ownerCanRead(
    machineId: string,
    ownerGithubId: number | null,
    job: PickedJob,
  ): Promise<boolean | "rate_limited"> {
    let allowed = false;
    if (ownerGithubId !== null) {
      const key = `${job.installationId}:${job.repositoryId}:${ownerGithubId}`;
      try {
        allowed = await this.ownerAccess.get(key, OWNER_ACCESS_TTL_MS, async () =>
          userCanReadRepo(
            await appInstallationToken(this.env, job.installationId),
            job.repo,
            ownerGithubId,
          ),
        );
      } catch (error) {
        this.log.warn("router.owner_access_unknown", "machine owner's repo access unknown", {
          machineId,
          repo: job.repo,
          rateLimited: error instanceof GitHubRateLimitError,
          error,
        });
        if (error instanceof GitHubRateLimitError) return "rate_limited";
      }
    }
    if (!allowed)
      this.log.info("router.machine_skipped", "machine skipped: owner can't read repo", {
        machineId,
        repo: job.repo,
      });
    return allowed;
  }

  /**
   * Where the run's next job goes, walking the repository's runner order (src/routing/runner-orders.ts): a machine route's
   * `rr-<id>`, the job's own `github` label, or no runner and the reason. A GitHub step with a
   * minutes limit passes the job on once the job's account nears its included quota.
   * `retryUntil` is the caller's deadline for retrying D1 reads (retryDeadline).
   *
   * Asked again with the same `routeId`, by a caller whose call failed, it routes the job once,
   * whether the first call never arrived, is still being answered, or was answered and lost.
   *
   * During a deploy, a caller still on the version before may ask. Its job has no entry for a
   * provider added since, so fill it in as one the relay left out.
   */
  async route(job: PickedJob, retryUntil?: number): Promise<RouteDecision> {
    const routeId = job.routeId ?? newRouteId();
    // A pool label must go through the private self-hosted step, even when a relay
    // also passes it as a hosted fallback.
    const inputs = byRunnerKey((key) => {
      const labels = job[key] ?? [];
      return key !== "machine" && labels.some(poolIdFromLabel) ? [] : labels;
    });
    return this.answering.get(
      routeId,
      Infinity,
      () => this.answerOnce({ ...job, ...inputs, routeId }, routeId, retryUntil),
      () => false,
    );
  }

  private async answerOnce(job: PickedJob, routeId: string, retryUntil?: number) {
    const asked = await this.ctx.storage.get<Asked>(ASKED_KEY + routeId);
    if (asked) {
      this.log.info("router.asked_again", "a pick asked again", {
        routeId,
        repo: job.repo,
        runId: job.runId,
        answered: Boolean(asked.decision),
      });
      if (asked.decision) return asked.decision;
      await this.undoPick(routeId, job);
      job = { ...job, uncounted: true };
    }
    const decision = await this.answer(job, retryUntil);
    // The caller has its answer either way, so a failure only matters if it's lost too.
    await this.keepAnswer(routeId, decision).catch((error) =>
      this.log.warn("router.answer_not_kept", "a pick's answer not kept", { routeId, error }),
    );
    return decision;
  }

  private async keepAnswer(routeId: string, decision: RouteDecision) {
    const now = Date.now();
    await this.ctx.storage.put(ASKED_KEY + routeId, { at: now, decision } satisfies Asked);
    if (now - this.askedClearedAt < ASKED_TTL_MS) return;
    this.askedClearedAt = now;
    const asked = await this.ctx.storage.list<Asked>({ prefix: ASKED_KEY });
    const old = [...asked].filter(([, { at }]) => now - at > ASKED_TTL_MS).map(([key]) => key);
    await this.deleteKeys(old);
  }

  // delete() takes at most 128 keys at a time.
  private async deleteKeys(keys: string[]) {
    for (let i = 0; i < keys.length; i += 128)
      await this.ctx.storage.delete(keys.slice(i, i + 128));
  }

  // Gives back the machine, sandbox or place in line a pick took before it was cut off with no
  // answer. Nobody got its label, so no job is on it. A lease's hold, or a machine's with no route
  // stored yet, is taken again under the same id, or lapses.
  private async undoPick(routeId: string, job: PickedJob) {
    const poolId = poolIdFromLabel(job.machine[0] ?? "");
    if (poolId)
      await releasePool(
        createDb(this.env.DB),
        { workspaceId: job.workspaceId, poolId, routeId },
        this.env.RUNNER_POOL_LINK,
      ).catch((error) =>
        this.log.warn("router.hold_not_dropped", "cut-off pick's pool hold not dropped", {
          routeId,
          poolId,
          error,
        }),
      );
    await this.runningRoom.undo(routeId);
    const route = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + routeId);
    const sandboxes = await this.ctx.storage.list({ prefix: SANDBOX_KEY });
    await this.deleteKeys([
      WAIT_KEY + routeId,
      ROUTE_KEY + routeId,
      ...[...sandboxes.keys()].filter((key) => key.endsWith(routeId)),
    ]);
    // A runner added from GitHub has no MachineLink holding its slot.
    if (!route || route.routingLabel) return;
    const { machineId } = route;
    try {
      await this.env.MACHINE_LINK.getByName(machineId).dropHold(routeId);
    } catch (error) {
      this.log.warn("router.hold_not_dropped", "cut-off pick's machine hold not dropped", {
        routeId,
        machineId,
        error,
      });
    }
  }

  private async answer(job: PickedJob, retryUntil?: number): Promise<RouteDecision> {
    const ids = {
      workspaceId: job.workspaceId,
      installationId: job.installationId,
      repo: job.repo,
      runId: job.runId,
    };
    return withLogContext(ids, () =>
      traced(
        "router.route",
        {
          "relayrunner.workspace_id": job.workspaceId,
          "github.installation_id": job.installationId,
          "github.repository": job.repo,
          "github.run_id": job.runId,
          "relayrunner.retry": Boolean(job.retry),
        },
        async (span) => {
          const startedAt = Date.now();
          // The relay is claimed by now, so it can't be left for a later pick.
          const decision = await outlastOverload(() => this.decide(job), retryUntil);
          logDecision(job, decision, Date.now() - startedAt);
          if (decision.runner !== null) await this.countRouted();
          span.setAttributes({
            "relayrunner.skipped": decision.skipped.length,
            "relayrunner.own_order": Boolean(decision.ownOrder),
            ...(decision.runner === null
              ? { "relayrunner.reason": decision.reason }
              : {
                  "relayrunner.runner": decision.runner,
                  "relayrunner.step": decision.step,
                  "relayrunner.waited": Boolean(decision.waited),
                  "relayrunner.last_resort": decision.skipped.some((step) => step.lastResort),
                }),
          });
          return decision;
        },
      ),
    );
  }

  // Walks the order, then ends the hold the walk may have placed (RunningRoom), even if it failed.
  private async decide(job: PickedJob): Promise<RouteDecision> {
    const pick = job.routeId ?? newRouteId();
    let sentTo: string | null = null;
    try {
      const decision = await this.walkOrder(job, pick);
      sentTo = providerLabel(job, decision);
      return decision;
    } finally {
      try {
        await this.runningRoom.settle(pick, job.runId, sentTo);
      } catch (error) {
        this.log.warn("router.running_hold_unsaved", "running hold not stored", { error });
      }
    }
  }

  // What stops a job from fitting under a step's `maxRunning` and the provider account's own limits,
  // or null once its place is held under all of them.
  private async fullAt(
    db: Db,
    pick: string,
    job: PickedJob,
    key: HostedProviderId | "github",
    label: string,
    max: RunningMax | undefined,
    account: AccountLimits | null,
    backedUp = false,
  ): Promise<Omit<SkippedStep, "key"> | null> {
    const busy = account?.busy;
    const rooms = account?.rooms ?? [];
    // Whether the job is bigger than the whole account, which no count of its jobs changes.
    const neverFits = () => {
      for (const room of rooms) {
        const check = accountCheck(key as HostedProviderId, label, room, [], { seen: [] });
        const full = check?.limitOn([]);
        if (full && exceedsAccount(full)) return full;
      }
      return null;
    };
    if (busy || backedUp) {
      // The job would already wait. Check the plan without reading jobs or reserving capacity.
      const full = neverFits();
      if (full || !busy) return full;
      return "backlog" in busy
        ? { reason: "backed_up", backlog: busy.backlog }
        : { reason: "provider_full", room: busy.room };
    }
    const counted = [
      ...(max ? [max] : []),
      ...rooms.flatMap((room) => (room.unit !== "usd" && room.used === undefined ? [room] : [])),
    ];
    let jobs: CountedJobs | null = null;
    if (counted.length > 0)
      try {
        const sized = counted.some(({ unit }) => unit === "vcpus");
        jobs = await withoutOutlasting(() => this.runningRoom.count(db, job, key, sized));
      } catch (error) {
        this.log.warn("router.running_jobs_unread", "running jobs not read", { error });
        // Uncounted, the job fits unless it never could.
        const full = neverFits();
        if (full) return full;
      }
    const checks = rooms.flatMap(
      (room) => accountCheck(key as HostedProviderId, label, room, account?.seen ?? [], jobs) ?? [],
    );
    // Last, since a job too big for the account never starts there, and the skip should say so.
    if (max && jobs) checks.push(stepCheck(key, label, max, jobs));
    if (checks.length === 0) return null;
    await this.runningRoom.load();
    return this.runningRoom.place(pick, job.runId, label, checks);
  }

  private async walkOrder(job: PickedJob, pick: string): Promise<RouteDecision> {
    const db = createDb(this.env.DB);
    // The limits on the job at a provider with an entry in src/providers/limits, null at any other.
    const oldLimits = new Set<HostedProviderId>();
    const accountLimits = async (key: HostedProviderId) => {
      const account = await this.accounts.limitsFor(db, job.workspaceId, key, {
        repo: job.repo,
        label: job[key][0],
        starters: job,
      });
      if (account?.old && !oldLimits.has(key))
        addLogContext({ oldLimits: [...oldLimits.add(key)] });
      return account;
    };
    // The full machines the Self-hosted steps found, if the walk got that far, to tell them when a
    // later step takes the job.
    const spilled: string[] = [];
    const [[workspace], resolved, , over, refusal, budget, spendLimits, catalog] =
      await Promise.all([
        db
          .select({
            skipUnhealthy: schema.workspace.skipUnhealthyRunners,
            accountType: schema.githubInstallation.accountType,
            accountLogin: schema.githubInstallation.accountLogin,
          })
          .from(schema.workspace)
          .leftJoin(
            schema.githubInstallation,
            eq(schema.githubInstallation.id, schema.workspace.installationId),
          )
          .where(eq(schema.workspace.id, job.workspaceId))
          .limit(1),
        routingOrder(db, job.workspaceId, job.repositoryId, job.router),
        // Jobs already waiting get a free slot before this one can.
        this.drain(),
        // A relay that routes several jobs counts once, on its first leg (RouteRequest.uncounted).
        this.countRelay(db, job),
        // A public repo's standard runner is free, so GitHub's billing refusal doesn't hold it up.
        freeOnGitHub(job) ? NO_REFUSAL : this.githubRefusal(job.installationId),
        job.github.length === 0 || freeOnGitHub(job)
          ? null
          : this.githubBudget(db, job.installationId),
        this.spendLimits(),
        // Cached per isolate, so this reads D1 at most once a minute.
        loadCatalog(db),
      ]);
    // A relay that asks for a router config the workspace doesn't have fails rather than walk
    // another order: the config may be there to keep its jobs off steps the others have.
    if ("missing" in resolved)
      return {
        runner: null,
        reason: `${NO_RUNNER}: ${unknownRouterText(resolved.missing)}`,
        skipped: [],
        notInOrder: [],
        router: resolved.missing,
      };
    const { order, scope } = resolved;
    const ordered = retryOrder(preferFirst(order, job.first), job.retry);
    const limited = methodDisabledOrder(
      spendLimitedOrder(over ? limitedOrder(ordered, over) : ordered, spendLimits.skip),
      catalog,
    );
    const refused =
      typeof refusal.gate === "object" ? refusedOrder(limited, refusal.gate) : limited;
    // Holds back a trial due after a refusal too: it would only be refused again.
    const walk = budget ? budgetSpentOrder(refused, budget) : refused;
    const fallback = hasLaterStep(walk, job);
    // A provider's free minutes, for its step's cap. Blacksmith's count only changes when the hourly
    // sync lands; Groundbox's, Avrea's and a connected Jog's come from their accounts.
    // Checklane's, and Jog's without a connection, are the job's own account's, from its spend, which a
    // minute-old read covers.
    const freeMinutes: FreeMinutesCheck = async (key) => {
      const reported = (await accountLimits(key))?.freeMinutes ?? null;
      // Only Groundbox's and Avrea's own counts: without a connection, a minutes limit there doesn't
      // hold jobs back.
      if (reported || key === "groundbox" || key === "avrea") return reported;
      if (key === "checklane" || key === "jog")
        return this.spendMinutes.get(`${job.installationId}:${key}`, SPEND_TTL_MS, () =>
          spendMinutes(db, job.installationId, key),
        );
      return this.freeMinutes.get(job.workspaceId, SPEND_TTL_MS, () =>
        blacksmithMinutes(db, job.workspaceId),
      );
    };
    const walked = await decideRoute(
      walk,
      // Some hosted providers only serve organizations (SKIPS_PERSONAL_ACCOUNTS).
      { ...job, personal: workspace?.accountType === "User" },
      // Off: machines that keep failing jobs in setup still take them.
      async (ignoreHealth, runners) => {
        if (job.machine.some(poolIdFromLabel)) {
          const poolId = poolIdFromLabel(job.machine[0]);
          if (!poolId || job.machine.length !== 1 || runners === "personal") return null;
          try {
            return await pickRunnerPool(db, this.env, job, poolId, pick);
          } catch (error) {
            this.log.warn("router.pool_unavailable", "runner pool could not take the job", {
              poolId,
              error,
            });
            return null;
          }
        }
        const machine = await this.pickMachine(job, {
          ignoreHealth: ignoreHealth || workspace?.skipUnhealthy === false,
          runners,
          fallback,
        });
        if (machine && typeof machine === "object" && "full" in machine && machine.machineIds)
          spilled.push(...machine.machineIds);
        return machine;
      },
      // The job's own account: each GitHub account has its own quota, never pooled (#117).
      () => accountUsage(db, job.installationId),
      // Off: every hosted step takes its jobs, however they've been going.
      workspace?.skipUnhealthy === false
        ? undefined
        : (key, label, peek) => this.checkHealth(healthId(key, label), peek),
      // Also per account: a provider bills each GitHub org on its own.
      // Spend only grows as jobs finish, and a limit is a soft cap, so a minute-old read will do.
      async (key, { once = false, pastFree }) => {
        const free =
          pastFree && isFreeMinutesProvider(key)
            ? ((await accountLimits(key))?.freeMinutes?.quotaMinutes ?? usualFreeMinutes(key))
            : 0;
        // Kept per count of free minutes, so a failed read of a provider's account only holds its
        // step back until the account reads again.
        return this.spend.get(
          `${job.installationId}:${key}:${once ? "once" : "month"}:${free}`,
          SPEND_TTL_MS,
          () => accountSpend(db, job.installationId, key, Date.now(), once, free),
        );
      },
      freeMinutes,
      // Only these providers' connections say when the provider wouldn't run a job.
      async (key) => {
        const account = await accountLimits(key);
        return account?.held ?? null;
      },
      (key, peek) =>
        this.checkAccess(
          key,
          job,
          workspace?.accountType ?? null,
          workspace?.accountLogin ?? null,
          peek,
        ),
      // A sandbox provider takes the job once the workspace connected it, on a label made for this
      // job that carries the size, so the sandbox started for it fits (src/ingest/webhook-queue.ts).
      async (key, cpus) => this.sandboxPick(db, job, key, cpus),
      async (key) => (await accountLimits(key))?.takesPublicRepos ?? false,
      // A provider's limits are per account, so its jobs from every repo count. Unread, no step is
      // skipped for its wait.
      async (key, label, minutes) => {
        const now = Date.now();
        try {
          const queued = await this.queuedJobs.get(job.installationId, BACKLOG_TTL_MS, () =>
            withoutOutlasting(() => queuedOnProviders(db, job.installationId, now)),
          );
          return backlogOn(queued, key, label, minutes, now);
        } catch (error) {
          this.log.warn("router.queued_jobs_unread", "queued jobs not read", { error });
          return null;
        }
      },
      async (key, label, max, backedUp) => {
        const account = key === "github" ? null : await accountLimits(key);
        return this.fullAt(db, pick, job, key, label, max, account, backedUp);
      },
      () => this.runningRoom.release(pick),
      (key, label) => this.stuckOn(key, label, job),
      (key) => this.claimRepoTrial(key, job.repositoryId),
    );
    const decision: RouteDecision =
      "paused" in resolved && walked.runner === null
        ? { ...walked, reason: `${ROUTING_PAUSED_TEXT} ${walked.reason}` }
        : {
            ...walked,
            ...(scope === "repository" && { ownOrder: true as const }),
            ...(resolved.name && { router: resolved.name }),
          };
    if (refusal.gate === "trial" && decision.runner !== null && decision.step === "github")
      await this.markTrial(refusedKey(job.installationId), refusal.state!);
    const spendTrial = decision.runner !== null && spendLimits.trials.get(decision.step ?? "");
    if (spendTrial) await this.markTrial(spendLimitKey(decision.step!), spendTrial);
    // Balance's runners are counted by the provider itself, which says full with a 429.
    if (decision.runner !== null && decision.step !== null && isSandboxProvider(decision.step))
      await this.ctx.storage.put(SANDBOX_KEY + decision.runner, {
        provider: decision.step,
        at: Date.now(),
      } satisfies SandboxHold);
    if (waitsForMachine(decision)) return this.wait(job, decision);
    if (decision.runner !== null && spilled.length > 0) await this.tellSpilled(spilled);
    return decision;
  }

  // Whether RelayRunner re-ran this job because it waited on the provider without starting, so going
  // back there would only fail it again. Not while the provider starts or runs the account's other
  // jobs, since the job may then only be in line. A person's own re-run may go back: they may have
  // fixed what kept the provider from starting it.
  private async stuckOn(key: HostedProviderId, label: string, job: PickedJob): Promise<boolean> {
    if (job.retry?.kind !== "provider_missed" || job.retry.failedStep !== key) return false;
    try {
      return !(await withoutOutlasting(() => this.staysInLine(key, { ...job, label }, false)));
    } catch (error) {
      this.log.warn("router.line_jobs_unread", "jobs on the provider not read", { error });
      return false;
    }
  }

  /** The workspace's relays so far this minute and UTC day (src/routing/usage-limits.ts). */
  async usage(): Promise<UsageCount | null> {
    // Another relay may have counted while storage answered: keep its count over the stored one.
    if (this.count === undefined) {
      const stored = await this.ctx.storage.get<UsageCount>(USAGE_KEY);
      this.count ??= stored;
    }
    return this.count ?? null;
  }

  /**
   * Counts the relay against the workspace's limits and says which one it's past, or null. The
   * day's first relay past a limit opens the workspace's usage health issue and pings operators;
   * the first relay of a later day within its limits clears it. Past a soft daily limit, the relay
   * still routes and only operators are pinged.
   */
  private async countRelay(db: Db, { workspaceId, routeId, uncounted }: PickedJob) {
    try {
      const [limits] = await Promise.all([
        this.limits.get(workspaceId, LIMITS_TTL_MS, () => usageLimits(db, workspaceId)),
        this.usage(),
      ]);
      // Read the count after the limits arrive: other relays may have counted while D1 answered.
      const count = countRelay(this.count, Date.now(), uncounted ? 0 : 1);
      const over = overLimit(count, limits);
      const told = count.limitedDay;
      if (over && told !== count.day) count.limitedDay = count.day;
      else if (!over && told && told !== count.day) delete count.limitedDay;
      const soft = overSoftLimit(count, limits);
      const tellSoft = soft && count.softLimitedDay !== count.day;
      if (tellSoft) count.softLimitedDay = count.day;
      this.count = count;
      // In one write, so a pick that asks again is never counted twice.
      await this.ctx.storage.put({
        [USAGE_KEY]: count,
        ...(routeId && { [ASKED_KEY + routeId]: { at: Date.now() } satisfies Asked }),
      });
      if (tellSoft)
        await enqueueOperatorPing({
          kind: "usage_limited",
          workspaceId,
          day: count.day,
          ...soft,
          soft: true,
        });
      if (count.limitedDay !== told) {
        if (over) this.log.warn("router.usage_limited", "workspace passed its relay limit", over);
        await Promise.all([
          recordOutcomes(db, [usageLimitOutcome(workspaceId, over)]),
          over &&
            enqueueOperatorPing({ kind: "usage_limited", workspaceId, day: count.day, ...over }),
        ]);
      }
      return over;
    } catch (error) {
      // A limit that can't be checked lets the relay through.
      this.log.warn("router.usage_unchecked", "relay limit not checked", { error });
      return null;
    }
  }

  /** Counts a job the Router sent to a runner, for the usage meter (src/usage-meter.ts). */
  private async countRouted() {
    try {
      await this.usage();
      const count = countRouted(this.count, Date.now());
      this.count = count;
      await this.ctx.storage.put(USAGE_KEY, count);
    } catch (error) {
      this.log.warn("router.routed_uncounted", "routed job not counted", { error });
    }
  }

  // Tells each full machine a job that fit it went elsewhere, so its app can say so.
  private async tellSpilled(machineIds: string[]) {
    const at = Date.now();
    await Promise.all(
      machineIds.map(async (id) => {
        try {
          await this.env.MACHINE_LINK.getByName(id).spilled(at);
        } catch (error) {
          this.log.warn("router.spillover_not_sent", "spillover not sent to machine", {
            machineId: id,
            error,
          });
        }
      }),
    );
  }

  // Every machine that fits is full and nothing else in the order takes the job: it waits in line
  // for a slot instead of failing. The pick answers the route's label now, so the job sits queued
  // on GitHub (up to its 24 hours) like any job waiting for a self-hosted runner; drain makes the
  // route once a machine has room.
  private async wait(
    job: PickedJob,
    decision: Extract<RouteDecision, { runner: null }>,
  ): Promise<RouteDecision> {
    // It waits for the machines of the step that found them full.
    const runners = decision.skipped.find((step) => step.reason === "machine_full")?.runners;
    // The line can only hand a job to a connected machine. When every full machine is a runner
    // added from GitHub, the job queues on GitHub for one of them instead, by its own label.
    const queued = await this.pickMachine(job, {
      ignoreHealth: !(await this.skipsUnhealthy(job.workspaceId)),
      runners,
      queue: true,
    });
    if (typeof queued === "string") return waitingDecision(decision, queued);
    const waiting: WaitingJob = {
      id: job.routeId ?? newRouteId(),
      queuedAt: Date.now(),
      repositoryId: job.repositoryId,
      runId: job.runId,
      job: runners ? { ...job, machineRunners: runners } : job,
      passed: decision.skipped.filter((step) => step.key !== "machine"),
    };
    await this.ctx.storage.put(WAIT_KEY + waiting.id, waiting);
    await this.wakeIn(WAIT_POLL_MS);
    // Its routing.decision line (result "waiting") says why, and which route it waits on.
    return waitingDecision(decision, routeLabel(waiting.id));
  }

  /**
   * Gives free machine slots to waiting jobs, longest waiting first. A job a machine takes gets its
   * route under the id its pick answered, and once its `queued` webhook has come, goes to the
   * machine. Jobs that want the same machines as one that found none free wait their turn behind it.
   */
  async drain(): Promise<void> {
    const now = Date.now();
    const stored = await this.ctx.storage.list<WaitingJob>({ prefix: WAIT_KEY });
    if (stored.size === 0) return this.tellWaiting(new Map());
    const kept = waitingLine([...stored.values()], now);
    if (kept.length < stored.size) {
      const live = new Set(kept.map((entry) => WAIT_KEY + entry.id));
      const expired = [...stored.keys()].filter((key) => !live.has(key));
      await this.deleteKeys(expired);
    }
    const line = kept.filter((entry) => !entry.parked);
    // Per set of machines a job wants that took none: true when none of them is online (the job
    // ends after a while), false when they're only busy (it waits).
    const stuck = new Map<string, boolean>();
    // Per set of wanted machines that are all busy, their ids, and how many jobs wait on each.
    const busy = new Map<string, string[]>();
    const waitingOn = new Map<string, QueueEntry[]>();
    let left = 0;
    for (const entry of line) {
      const wants = wantsKey(entry.job);
      let none = stuck.get(wants);
      if (none === undefined) {
        const pick = await this.pickMachine(entry.job, {
          waiting: entry,
          ignoreHealth: !(await this.skipsUnhealthy(entry.job.workspaceId)),
        });
        if (typeof pick === "string") {
          if (!(await this.handOff(entry))) left++;
          continue;
        }
        none = !(pick && ("full" in pick || "rateLimited" in pick));
        stuck.set(wants, none);
        if (pick && "full" in pick) busy.set(wants, pick.machineIds ?? []);
      }
      // Now, not when the drain began: a D1 overload can hold it up for minutes.
      if (await this.noMachine(entry, none, Date.now())) continue;
      left++;
      const queued: QueueEntry = {
        repo: entry.job.repo,
        since: entry.queuedAt,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.workflow ? { workflow: entry.workflow } : {}),
      };
      for (const id of busy.get(wants) ?? [])
        waitingOn.set(id, [...(waitingOn.get(id) ?? []), queued]);
    }
    await this.tellWaiting(waitingOn, line[0]?.job.workspaceId);
    if (left > 0) await this.wakeIn(WAIT_POLL_MS);
  }

  // Sends a waiting job its machine took to that machine, once its `queued` webhook has said which
  // job it is (before that, the route waits for claim like any other). False when sending failed
  // or the machine went offline: the job goes back in line, in its old place.
  private async handOff(entry: WaitingJob): Promise<boolean> {
    const route = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + entry.id);
    if (route?.jobId === undefined) return true;
    const dispatch = {
      source: "waiting_line" as const,
      routeId: route.id,
      machineId: route.machineId,
      workspaceId: entry.job.workspaceId,
      jobId: route.jobId,
    };
    const startedAt = Date.now();
    try {
      await setJobMachine(createDb(this.env.DB), route.jobId, route.machineId);
      const result = await this.env.MACHINE_LINK.getByName(route.machineId).run({
        route,
        workspaceId: entry.job.workspaceId,
      });
      logDispatch({
        ...dispatch,
        result,
        sendMs: Date.now() - startedAt,
        waitMs: Date.now() - entry.queuedAt,
      });
      if (result === "sent" || result === "already_sent") return true;
    } catch (error) {
      logDispatch({
        ...dispatch,
        result: "error",
        transient: isTransientOverRpc(error),
        error,
        waitMs: Date.now() - entry.queuedAt,
      });
      // A machine's object that restarted on the way may have sent the job already. Then it checks
      // on the job itself, and another machine would be a second runner for it. The same goes for
      // one that can't say: `holds` lets go of the job if it never had it.
      const inHand = await this.env.MACHINE_LINK.getByName(route.machineId)
        .connecting(route.id, route.jobId)
        .catch(() => true);
      if (inHand) return true;
    }
    return !(await this.undispatch(route.id, route, () => entry));
  }

  // Puts a job in line again when its machine didn't take it, unless its route is no longer the one
  // it was sent for: a redelivered webhook may have put it back and given it another machine.
  private undispatch(
    routeId: string,
    sentFor: Dispatched | undefined,
    entryOf: (route: StoredRoute, job: PickedJob) => WaitingJob,
  ): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const route = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + routeId);
      if (!route?.job || route.jobId === undefined || route.state === "done") return false;
      if (sentFor && !sameDispatch(route, sentFor)) return false;
      await this.backInLine(route, entryOf(route, route.job));
      return true;
    });
  }

  /**
   * Puts a claimed job back in line when its machine didn't take it (MachineLink.run): it went
   * offline before the job reached it (#71), or reconnected without the place the job was routed to
   * (`wrong_place`). Otherwise the job would sit queued on a label nobody serves. The next machine
   * with room takes it, or the same one once it can; until then it waits like a job for a full
   * machine. The job keeps its place in line and its label. `sentFor` is the route that was sent, so
   * a late answer about it can't undo a later pick.
   */
  async requeue(
    routeId: string,
    {
      sentFor,
      result = "offline",
    }: { sentFor?: Dispatched; result?: "offline" | "wrong_place" } = {},
  ): Promise<void> {
    if (!(await this.undispatch(routeId, sentFor, waitingFrom))) return;
    this.log.info("router.requeued", "job back in line: its machine couldn't take it", {
      routeId,
      reason: result === "offline" ? "machine_offline" : "machine_wrong_place",
    });
    await this.drain();
  }

  /**
   * Puts a job back in line when it was sent to a machine but never started there: the machine
   * reported its runner failed, or went offline and its runner isn't connected to GitHub
   * (MachineLink). The machine's runner is already removed, so the next machine with room mints
   * another on the same label. The machine it was sent to goes last. After MAX_REQUEUES the job
   * ends instead (StrandedJob). A machine that was `removed` doesn't count towards that, nor does one
   * whose runner was never sent because our side restarted (`interrupted`), which isn't put last
   * either. `routedAt` is the route's `createdAt`, so handing back a job twice can't undo a later pick.
   */
  async requeueSent(
    routeId: string,
    jobId: number,
    machineId: string,
    {
      removed = false,
      interrupted = false,
      routedAt,
    }: { removed?: boolean; interrupted?: boolean; routedAt?: number } = {},
  ): Promise<void> {
    const moved = await this.ctx.blockConcurrencyWhile(async () => {
      const route = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + routeId);
      if (!route?.job || route.jobId !== jobId || route.machineId !== machineId) return null;
      if (routedAt !== undefined && route.createdAt !== routedAt) return null;
      const requeues = (route.requeues ?? 0) + (removed || interrupted ? 0 : 1);
      const entry: WaitingJob = {
        ...waitingFrom(route, route.job),
        requeues,
        ...(!interrupted && { avoid: machineId }),
      };
      if (requeues > MAX_REQUEUES) await this.ctx.storage.delete(ROUTE_KEY + route.id);
      else await this.backInLine(route, entry);
      return { entry, requeues };
    });
    if (!moved) return;
    await clearJobMachine(createDb(this.env.DB), jobId, machineId);
    this.log.info("router.requeued", "job back in line: it never started on its machine", {
      routeId,
      machineId,
      jobId,
      reason: removed ? "machine_removed" : interrupted ? "send_interrupted" : "not_started",
      requeues: moved.requeues,
    });
    if (moved.requeues > MAX_REQUEUES) await this.endWaiting(moved.entry, "runner_failed");
    else await this.drain();
  }

  // Notes how long a queued waiting job has had no machine online that could take it, and ends it
  // once that's NO_MACHINE_GIVE_UP_MS, so it doesn't sit queued for 24 hours. A job whose machines
  // are only busy keeps waiting. True when the job ended.
  private async noMachine(entry: WaitingJob, none: boolean, now: number): Promise<boolean> {
    // Read again: another drain may have given the job a machine, or noted it, since this one read
    // the line. The read and the write are storage calls in a row, so no other call runs between.
    const current = await this.ctx.storage.get<WaitingJob>(WAIT_KEY + entry.id);
    if (current?.jobId === undefined) return false;
    const note = (since: number | undefined) =>
      this.ctx.storage.put(WAIT_KEY + entry.id, { ...current, noMachineSince: since });
    if (!none) {
      if (current.noMachineSince !== undefined) await note(undefined);
      return false;
    }
    if (current.noMachineSince === undefined) {
      await note(now);
      return false;
    }
    if (now - current.noMachineSince < NO_MACHINE_GIVE_UP_MS) return false;
    // Read again under the lock: a machine may have taken it meanwhile.
    const ended = await this.ctx.blockConcurrencyWhile(async () => {
      if (!(await this.ctx.storage.get(WAIT_KEY + entry.id))) return false;
      await this.ctx.storage.delete(WAIT_KEY + entry.id);
      return true;
    });
    if (ended) await this.endWaiting(current, "no_machine");
    return ended;
  }

  // Ends a queued job no machine can take, with the reason, so its run finishes (StrandedJob logs
  // how it went).
  private endWaiting({ id, jobId, job, avoid }: WaitingJob, reason: StrandedReason) {
    const { installationId, repo } = job;
    return this.end({ id, jobId, installationId, repo, machineId: avoid }, reason);
  }

  // `routingLabel`: the added runner's label the job is queued on, when it isn't the route's own.
  private end(
    {
      id,
      jobId,
      installationId,
      repo,
      routingLabel,
      machineId,
    }: Pick<Route, "id" | "jobId" | "installationId" | "repo" | "routingLabel"> & {
      machineId?: string;
    },
    reason: StrandedReason,
    tries = 1,
  ) {
    return this.env.STRANDED_JOB.getByName(strandedJobName(id, jobId!, tries)).start({
      routeId: id,
      jobId: jobId!,
      installationId,
      repo,
      reason,
      ...(routingLabel && { label: routingLabel }),
      ...(machineId && { machineId }),
    });
  }

  // Ends a route whose job didn't reach its machine and puts the job back in line under the same
  // id, giving back the machine's slot. A machine took it just now, so its wait for one starts over.
  // The alarm comes first and the machine last, so neither a restart nor a machine that doesn't
  // answer leaves the job in line with nothing to look at it.
  private async backInLine(route: StoredRoute, entry: WaitingJob) {
    await this.wakeIn(WAIT_POLL_MS);
    await this.ctx.storage.put(WAIT_KEY + route.id, {
      ...entry,
      jobId: route.jobId,
      noMachineSince: undefined,
    });
    await this.ctx.storage.delete(ROUTE_KEY + route.id);
    try {
      await this.env.MACHINE_LINK.getByName(route.machineId).dropHold(route.id);
    } catch (error) {
      // The hold ends by itself after ROUTE_HOLD_MS.
      this.log.warn("router.hold_not_dropped", "machine's hold for a requeued job not dropped", {
        routeId: route.id,
        machineId: route.machineId,
        error,
      });
    }
  }

  // Tells each machine which of this workspace's jobs wait on it, when that changed since it was
  // last told, including machines no job waits on any more. `workspaceId` is unknown when no job
  // is left, and then comes from the last time.
  private async tellWaiting(waitingOn: Map<string, QueueEntry[]>, workspaceId?: string) {
    const told = await this.ctx.storage.get<WaitingTold>(WAITING_TOLD_KEY);
    const workspace = workspaceId ?? told?.workspaceId;
    const before = told?.machines ?? {};
    const ids = new Set([...Object.keys(before), ...waitingOn.keys()]);
    const said = (jobs: QueueEntry[] | number | undefined) =>
      jobs === undefined || (Array.isArray(jobs) && jobs.length === 0) ? "" : JSON.stringify(jobs);
    const changed = [...ids].filter((id) => said(waitingOn.get(id)) !== said(before[id]));
    if (!workspace || changed.length === 0) return;
    await Promise.all(
      changed.map(async (id) => {
        try {
          await this.env.MACHINE_LINK.getByName(id).setWaiting(workspace, waitingOn.get(id) ?? []);
        } catch (error) {
          this.log.warn("router.waiting_count_not_sent", "waiting count not sent to machine", {
            machineId: id,
            error,
          });
        }
      }),
    );
    const next: WaitingTold = { workspaceId: workspace, machines: Object.fromEntries(waitingOn) };
    await this.ctx.storage.put(WAITING_TOLD_KEY, next);
  }

  async alarm() {
    await this.drain();
    await this.checkAdded();
  }

  /**
   * Ends jobs still queued for runners added from GitHub that shouldn't keep waiting for them. An
   * added runner takes any job queued on its plain labels, so it can start another one first. Only
   * the runners carrying a job's label can take it, so nothing else does meanwhile.
   *
   * After NOT_STARTED_MS, a job on one runner's own label that another step could take is ended and
   * its relay re-run (ProviderTakeover), so it goes there. A job with nowhere else to go, whose
   * relay can't be re-run, or on a pool label keeps waiting while a runner with its label is online,
   * and ends once none has been for NO_MACHINE_GIVE_UP_MS, like a job for a connected machine.
   *
   * A job stays watched until its webhooks say it started or ended, so one that StrandedJob
   * couldn't end is tried again.
   */
  private async checkAdded(): Promise<void> {
    const now = Date.now();
    const watched = (await this.routes(now)).filter(
      (route) => route.state === "dispatched" && route.unstarted?.checkAt !== undefined,
    );
    const workspaceId = this.ctx.id?.name;
    if (watched.length === 0 || !workspaceId) return;
    for (const route of watched) {
      // The alarm also fires for the waiting line, so often none is due yet.
      if (route.unstarted!.checkAt! > now) continue;
      try {
        await this.checkAddedJob(workspaceId, route, now);
      } catch (error) {
        this.log.warn("router.added_job_unchecked", "job on an added runner not checked", {
          routeId: route.id,
          error,
        });
      }
    }
    await this.wakeIn(ADDED_CHECK_MS);
  }

  private async checkAddedJob(workspaceId: string, route: StoredRoute, now: number) {
    const unstarted = route.unstarted!;
    const jobId = route.jobId!;
    // Read again before each write: the job may have started since.
    const update = async (change: Partial<StoredRoute>) => {
      const current = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + route.id);
      if (current?.state !== "dispatched") return false;
      await this.ctx.storage.put(ROUTE_KEY + route.id, { ...current, ...change });
      return true;
    };
    // Its later webhook can be handled before its `queued` one, and then never released the route.
    if (await startedJobStatus(createDb(this.env.DB), jobId)) {
      await update({ state: "done" });
      return;
    }
    const offline = await this.addedOffline(route);
    // GitHub couldn't say: an earlier offline reading stands.
    const offlineSince =
      offline === null
        ? unstarted.offlineSince
        : offline
          ? (unstarted.offlineSince ?? now)
          : undefined;
    const reason = (await this.shouldMove(workspaceId, route, now))
      ? "not_started"
      : offline &&
          now - offlineSince! >= NO_MACHINE_GIVE_UP_MS &&
          !(await this.poolJustPicked(route, now))
        ? "no_machine"
        : null;
    const tries = unstarted.tries ?? 0;
    if (!reason || tries >= MAX_END_TRIES) {
      await update({ unstarted: { ...unstarted, checkAt: now + ADDED_CHECK_MS, offlineSince } });
      return;
    }
    // StrandedJob waits up to 2 minutes for the job, so give it time before trying again.
    const next = { ...unstarted, checkAt: now + NOT_STARTED_MS, offlineSince, tries: tries + 1 };
    if (!(await update({ unstarted: next }))) return;
    this.log.info("router.added_job_ended", "ending a job its added runner didn't start", {
      routeId: route.id,
      machineId: route.machineId,
      jobId,
      reason,
      tries: next.tries,
    });
    await this.end(route, reason, next.tries);
  }

  // Whether a job on an added runner's own label waited long enough to go to a later step, and can.
  private async shouldMove(workspaceId: string, route: StoredRoute, now: number) {
    const { fallback, queuedAt, runAttempt } = route.unstarted!;
    if (!fallback || now - queuedAt! < NOT_STARTED_MS || runAttempt >= MAX_TAKEOVER_ATTEMPT)
      return false;
    // Off: the workspace wants its jobs to wait.
    if (!(await this.skipsUnhealthy(workspaceId))) return false;
    const { installationId, repositoryId, runId } = route;
    const label = route.routingLabel!;
    const db = createDb(this.env.DB);
    // StrandedJob's runner takes whichever job GitHub offers it on the label, so it only goes in
    // while this is the only one, counting a pick whose job is about to queue.
    const sharesLabel = (await this.routes(now)).some(
      (other) =>
        other.state === "reserved" && other.routingLabel === label && holdsMachine(other, now),
    );
    if (sharesLabel || (await othersQueuedOn(db, installationId, label, route.jobId!, now)))
      return false;
    return (await missedRelay(db, repositoryId, runId, runAttempt, label)) !== null;
  }

  // Whether another job was sent to the route's pool label too lately to end. StrandedJob's runner
  // takes whichever job GitHub offers it on the label, so all of them have to have waited long enough.
  private async poolJustPicked(route: StoredRoute, now: number) {
    return (
      onPool(route) &&
      (await this.routes(now)).some(
        (other) =>
          other.id !== route.id &&
          other.routingLabel === route.routingLabel &&
          other.state !== "done" &&
          now - (other.unstarted?.queuedAt ?? other.createdAt) < NO_MACHINE_GIVE_UP_MS,
      )
    );
  }

  // Whether no runner that could take a job on added runners is online, as GitHub lists them. Null
  // when GitHub can't be asked.
  private async addedOffline(route: StoredRoute): Promise<boolean | null> {
    if (onPool(route)) return this.poolOffline(route, route.unstarted!.scopes!);
    const [machine] = await createDb(this.env.DB)
      .select({
        githubRunnerId: schema.machine.githubRunnerId,
        githubRepositoryId: schema.machine.githubRepositoryId,
      })
      .from(schema.machine)
      .where(and(eq(schema.machine.id, route.machineId), isNull(schema.machine.revokedAt)))
      .limit(1);
    if (!machine) return true;
    const scope = addedRunnerScope(machine, route.repo.split("/")[0], route.repo)!;
    const list = await this.githubRunners(route.installationId, scope);
    if (!list) return null;
    return list.runners.find((r) => r.id === machine.githubRunnerId)?.status !== "online";
  }

  // As addedOffline, for a pool label. Only where its runners are registered is asked, since GitHub
  // may refuse to list the others: an org can leave out the permission for its repos' runners. Pausing
  // or removing a runner takes the label off it (machines.ts removeRelayLabels), so an online runner
  // without the label doesn't count, and neither does the one StrandedJob ends a job with.
  private async poolOffline(route: Route, scopes: RunnerScope[]): Promise<boolean | null> {
    let unknown = false;
    for (const each of scopes) {
      const list = await this.githubRunners(route.installationId, each);
      const serves = (r: GitHubRunner) =>
        r.status === "online" &&
        !isStrandedRunner(r.name) &&
        hasLabels(r.labels, [route.routingLabel!]);
      if (list?.runners.some(serves)) return false;
      if (!list) unknown = true;
    }
    return unknown ? null : true;
  }

  // Looks for free slots again within `ms`, unless an earlier look is already set.
  private async wakeIn(ms: number) {
    const at = Date.now() + ms;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Drops a waiting job that ended before any machine took it, such as a cancelled run. Its
   * `completed` webhook calls this. When no job has queued on the label yet, the one that ended may
   * only share it: GitHub reports a skipped job on the label its `runs-on` names, often before it
   * queues the job that runs. The label then keeps its place for that job, but takes no machine.
   */
  async dropWaiting(routeId: string, job: QueuedJob): Promise<void> {
    const waiting = await this.ctx.storage.get<WaitingJob>(WAIT_KEY + routeId);
    if (!waiting || !canClaim(waiting, job)) return;
    const parked = waiting.parked ?? [];
    if (parked.includes(job.jobId)) return;
    if (waiting.jobId === undefined)
      await this.ctx.storage.put(WAIT_KEY + routeId, {
        ...waiting,
        parked: [...parked, job.jobId],
      });
    else await this.ctx.storage.delete(WAIT_KEY + routeId);
    // Drain counts the jobs left, so the machines it waited on hear one fewer.
    if (parked.length === 0) await this.wakeIn(0);
  }

  // Null when the runner type may take the job, marking it as the trial when it's due one (never on
  // a `peek`, for a job that goes elsewhere); else why it's skipped.
  private async checkHealth(id: string, peek: boolean) {
    const state = await this.ctx.storage.get<LabelHealth>(HEALTH_KEY + id);
    const now = Date.now();
    const gate = healthGate(state, now, peek);
    if (gate === "ok") return null;
    if (gate === "trial") {
      await this.ctx.storage.put(HEALTH_KEY + id, { ...state, trialAt: now });
      this.log.info("provider.health_trial", "trial job for an unhealthy runner type", {
        runnerType: id,
      });
      return null;
    }
    return gate;
  }

  // Null when a hosted provider may take the repo's job or is due its trial (not on a `peek`); else
  // why it can't. The installed-apps check only covers orgs (GitHub lists an org's
  // installed Apps, not a personal account's) and the providers in APP_CHECKED. Unknown never
  // skips, and neither does a missing App while the provider keeps picking up the repo's jobs: it may
  // have a second App under a name we don't know. If it was removed, the first job left waiting there
  // is a miss, and from then on it skips.
  private async checkAccess(
    key: HostedProviderId,
    job: PickedJob,
    accountType: string | null,
    accountLogin: string | null,
    peek: boolean,
  ): Promise<ProviderAccess | null> {
    const state = await this.ctx.storage.get<RepoMiss>(MISS_KEY + missId(key, job.repositoryId));
    if (accountType === "Organization" && accountLogin && APP_CHECKED.includes(key)) {
      const installed = await this.providerApps.get(
        job.installationId,
        APPS_TTL_MS,
        async () => {
          try {
            const token = await appInstallationToken(this.env, job.installationId);
            return providersOfAppSlugs(await orgAppSlugs(token, accountLogin));
          } catch (error) {
            this.log.warn("github.apps_unavailable", "org's installed apps unavailable", {
              installationId: job.installationId,
              error,
            });
            return null;
          }
        },
        (apps) => apps !== null,
      );
      if (installed && !installed.includes(key)) {
        if (state || !(await this.providerSeen(key, job.repositoryId)))
          return { cause: "not_installed" };
        this.log.warn("provider.app_unmatched", "provider takes jobs without an App we know", {
          provider: key,
          installationId: job.installationId,
        });
      }
    }
    const gate = missGate(state, Date.now(), peek);
    return gate === "ok" || gate === "trial" ? null : gate;
  }

  // Marks a pick as the repo's trial when one is due. Under the lock, so only one pick gets it.
  private claimRepoTrial(key: HostedProviderId, repositoryId: number) {
    return this.ctx.blockConcurrencyWhile(async (): Promise<ProviderAccess | null> => {
      const id = MISS_KEY + missId(key, repositoryId);
      const state = await this.ctx.storage.get<RepoMiss>(id);
      const now = Date.now();
      const gate = missGate(state, now);
      if (gate === "ok") return null;
      if (gate !== "trial") return gate;
      await this.ctx.storage.put(id, { ...state, trialAt: now });
      this.log.info("provider.repo_trial", "trial job for a provider that missed the repo", {
        provider: key,
        repositoryId,
      });
      return null;
    });
  }

  /**
   * A job of the repo that queued at `queuedAt` waited on the provider with no runner. `slow`: the
   * provider can see the repo, and didn't start the job within the slow-start wait.
   */
  async providerMissed(
    key: HostedProviderId,
    repositoryId: number,
    slow: boolean,
    queuedAt: number,
  ): Promise<void> {
    const id = MISS_KEY + missId(key, repositoryId);
    const before = await this.ctx.storage.get<RepoMiss>(id);
    const state = missed(before, Date.now(), slow, queuedAt);
    if (state === before) return;
    await this.ctx.storage.put(id, state);
    // One that may not see the repo gets the minute again on its next job, not the slow-start wait.
    if (!slow) await this.ctx.storage.delete(SEEN_KEY + seenId(key, repositoryId));
    this.log.info("provider.repo_missed", "provider missed a job of the repo", {
      provider: key,
      repositoryId,
      slow,
      retryAt: state.retryAt,
    });
  }

  /**
   * A runner picked up a job of the repo on the provider that queued at `queuedAt`: it can see the
   * repo, and a miss ends unless it was a slow one and the job queued before it (pickupEnds).
   */
  async providerPicked(
    key: HostedProviderId,
    repositoryId: number,
    queuedAt: number,
  ): Promise<void> {
    await this.ctx.storage.put(SEEN_KEY + seenId(key, repositoryId), Date.now());
    const id = MISS_KEY + missId(key, repositoryId);
    const state = await this.ctx.storage.get<RepoMiss>(id);
    if (!state || !pickupEnds(state, queuedAt)) return;
    await this.ctx.storage.delete(id);
    this.log.info("provider.repo_recovered", "provider picked up a job of the repo again", {
      provider: key,
      repositoryId,
    });
  }

  /**
   * Whether a job that waited out the slow-start wait on the provider is only in line there, so its
   * takeover leaves it (leaveInLine). `rerun`: its relay would be re-run.
   */
  async staysInLine(
    key: HostedProviderId,
    job: { installationId: number; runId: number; label: string },
    rerun: boolean,
  ): Promise<boolean> {
    // A burst that queued together is checked together, so the read is shared.
    return leaveInLine(await this.jobsInLine(job.installationId), key, job, rerun);
  }

  private jobsInLine(installationId: number): Promise<LineJob[]> {
    return this.lineJobs.get(installationId, LINE_TTL_MS, () =>
      lineJobs(createDb(this.env.DB), installationId, Date.now()),
    );
  }

  /** Counts a job that waited long on a provider (src/routing/long-waits.ts). */
  async jobWaited(key: HostedProviderId | "github"): Promise<void> {
    const days = (await this.ctx.storage.get<WaitDays>(LONG_WAIT_KEY + key)) ?? {};
    await this.ctx.storage.put(LONG_WAIT_KEY + key, addWait(days, Date.now()));
  }

  /** A connected provider's account as last read, for the dashboard. */
  async providerAccount(workspaceId: string, provider: HostedProviderId) {
    return this.accounts.reading(createDb(this.env.DB), workspaceId, provider);
  }

  /** How many jobs waited long on each provider lately, for the Router page. */
  async longWaits() {
    const stored = await this.ctx.storage.list<WaitDays>({ prefix: LONG_WAIT_KEY });
    const byKey = [...stored].map(
      ([key, days]) =>
        [key.slice(LONG_WAIT_KEY.length) as HostedProviderId | "github", days] as const,
    );
    return longWaits(byKey, Date.now());
  }

  /**
   * Whether the provider picked up a job of the repo within SEEN_TTL_MS, so it can see it. Takeovers
   * only tell the Router (providerPicked) a minute after their job queued, which is too late for one
   * that queued beside it on a provider that runs one job at a time. So with the `installationId`,
   * the jobs running there now count too.
   */
  async providerSeen(
    key: HostedProviderId,
    repositoryId: number,
    installationId?: number,
  ): Promise<boolean> {
    const id = SEEN_KEY + seenId(key, repositoryId);
    const at = await this.ctx.storage.get<number>(id);
    if (at !== undefined && Date.now() - at < SEEN_TTL_MS) return true;
    if (installationId === undefined) return false;
    if (!tookRepoJob(await this.jobsInLine(installationId), key, repositoryId)) return false;
    await this.ctx.storage.put(id, Date.now());
    return true;
  }

  /**
   * Whether the provider has run no job of the repo since it missed one, so a job that queued at
   * `queuedAt` doesn't get the slow-start wait (stillMissing).
   */
  async providerStillMissing(
    key: HostedProviderId,
    repositoryId: number,
    queuedAt: number,
  ): Promise<boolean> {
    const [state, seenAt] = await Promise.all([
      this.ctx.storage.get<RepoMiss>(MISS_KEY + missId(key, repositoryId)),
      this.ctx.storage.get<number>(SEEN_KEY + seenId(key, repositoryId)),
    ]);
    return stillMissing(state, seenAt, queuedAt);
  }

  // The account's minutes and budget on GitHub once they're used up, or null. The billing poll only
  // reads GitHub every 15 minutes, so a minute-old answer will do.
  private async githubBudget(db: Db, installationId: number): Promise<GitHubBudget | null> {
    try {
      return await this.githubBudgets.get(installationId, SPEND_TTL_MS, () =>
        withoutOutlasting(async () => budgetSpent(await accountUsage(db, installationId))),
      );
    } catch (error) {
      this.log.warn("router.github_budget_unread", "GitHub budget not read", { error });
      return null;
    }
  }

  // Whether GitHub refuses the account's GitHub-hosted jobs now, for a pick, with the state it read.
  // A state past its trial or from an earlier billing month is forgotten.
  private async githubRefusal(installationId: number) {
    const state = await this.ctx.storage.get<Refusal>(refusedKey(installationId));
    const now = Date.now();
    const gate = refusalGate(state, now, cycleStart(new Date(now)).getTime());
    if (gate !== "forget") return { gate, state };
    await this.ctx.storage.delete(refusedKey(installationId));
    this.log.info("router.github_refusal_cleared", "GitHub takes the account's jobs again", {
      installationId,
    });
    return NO_REFUSAL;
  }

  /**
   * GitHub refused to start a GitHub-hosted job of the account for its billing
   * (src/ingest/github-refusals.ts): GitHub steps skip the account's jobs until a trial goes through.
   */
  async githubRefused(installationId: number, queuedAt: number): Promise<void> {
    const next = await this.noteRefused(refusedKey(installationId), queuedAt);
    if (next)
      this.log.warn("router.github_refused", "GitHub refused the account's jobs for billing", {
        installationId,
        retryAt: next.retryAt,
      });
  }

  // The hosted providers refusing jobs for their spend limit, for a pick: the windows their steps
  // skip for, and the states whose trial is due. The provider's billing period isn't known here, so
  // only a trial clears a state.
  private async spendLimits() {
    const stored = await Promise.all(
      SPEND_LIMIT_PROVIDERS.map((key) => this.ctx.storage.get<Refusal>(spendLimitKey(key))),
    );
    const skip = new Map<string, RefusedWindow>();
    const trials = new Map<string, Refusal>();
    const now = Date.now();
    for (const [index, key] of SPEND_LIMIT_PROVIDERS.entries()) {
      const state = stored[index];
      const gate = refusalGate(state, now);
      if (gate === "trial") trials.set(key, state!);
      else if (typeof gate === "object") skip.set(key, gate);
      else if (gate === "forget") {
        await this.ctx.storage.delete(spendLimitKey(key));
        this.log.info("router.spend_limit_cleared", "provider takes jobs again", { provider: key });
      }
    }
    return { skip, trials };
  }

  /**
   * A hosted provider refused a job that queued at `queuedAt` because the spend limit set there was
   * reached (src/ingest/provider-spend-limits.ts, src/routing/retries.ts): its steps skip the
   * workspace's jobs until a trial goes through. Not a miss: the provider is up.
   */
  async providerSpendLimited(key: HostedProviderId, queuedAt: number): Promise<void> {
    const next = await this.noteRefused(spendLimitKey(key), queuedAt);
    if (next)
      this.log.warn("router.spend_limited", "provider refused jobs for its spend limit", {
        provider: key,
        retryAt: next.retryAt,
      });
  }

  // A job that queued at `queuedAt` was refused (GitHub's billing or a provider's spend limit):
  // the new state, or null when it changed nothing.
  private async noteRefused(storageKey: string, queuedAt: number): Promise<Refusal | null> {
    const state = await this.ctx.storage.get<Refusal>(storageKey);
    const next = noteRefusal(state, queuedAt, Date.now());
    if (next === state) return null;
    await this.ctx.storage.put(storageKey, next);
    return next;
  }

  // The pick sent a refusing step's trial job.
  private async markTrial(storageKey: string, state: Refusal) {
    await this.ctx.storage.put(storageKey, { ...state, trialAt: Date.now() });
  }

  /**
   * The 15-minute sweep's recent jobs on hosted provider labels (sweepProviderHealth). Answers the
   * runner types that aren't starting jobs, for the workspace's alerts.
   */
  async updateHealth(jobs: JobSignal[], now: number): Promise<StalledRunner[]> {
    const stored = await this.ctx.storage.list<LabelHealth>({ prefix: HEALTH_KEY });
    const states = new Map(
      [...stored].map(([key, state]) => [key.slice(HEALTH_KEY.length), state]),
    );
    const puts: Record<string, LabelHealth> = {};
    const deletes: string[] = [];
    for (const [id, state] of updateHealth(states, jobs, now)) {
      if (!state) {
        deletes.push(HEALTH_KEY + id);
        states.delete(id);
        continue;
      }
      puts[HEALTH_KEY + id] = state;
      if ((state.trippedAt === null) !== (states.get(id)?.trippedAt == null))
        this.log.info(
          "provider.health_changed",
          state.trippedAt === null ? "runner type recovered" : "runner type unhealthy",
          { runnerType: id, healthy: state.trippedAt === null, misses: state.misses },
        );
      states.set(id, state);
    }
    // put() and delete() take at most 128 keys at a time; a workspace has far fewer runner types.
    if (Object.keys(puts).length) await this.ctx.storage.put(puts);
    if (deletes.length) await this.ctx.storage.delete(deletes);
    return stalledRunners(states, now);
  }

  /** The runner types the Router skips now, for the Router page. */
  async unhealthy() {
    const stored = await this.ctx.storage.list<LabelHealth>({ prefix: HEALTH_KEY });
    return [...stored.values()]
      .filter((state) => state.trippedAt !== null)
      .map(({ key, label, misses, retryAt }) => ({ key, label, misses, retryAt }));
  }

  /**
   * Whether the pick skips a hosted provider's runner type for the repo now: it isn't starting
   * jobs, it missed the repo's jobs, or it refused them for its spend limit, and no trial is due.
   * Doesn't take a trial.
   */
  async skipsProvider(key: HostedProviderId, label: string, repositoryId: number) {
    const [health, miss, spend] = await Promise.all([
      this.ctx.storage.get<LabelHealth>(HEALTH_KEY + healthId(key, label)),
      this.ctx.storage.get<RepoMiss>(MISS_KEY + missId(key, repositoryId)),
      this.ctx.storage.get<Refusal>(spendLimitKey(key)),
    ]);
    const now = Date.now();
    // The pick's own gates: an object means it skips the step.
    const gates = [healthGate(health, now), missGate(miss, now), refusalGate(spend, now)];
    return gates.some((gate) => typeof gate === "object");
  }

  /** "Try again now": clears a runner type, so jobs go to it again. */
  async clearHealth(key: string, label: string): Promise<void> {
    const id = HEALTH_KEY + healthId(key, label);
    const state = await this.ctx.storage.get<LabelHealth>(id);
    if (state?.trippedAt != null) await this.ctx.storage.put(id, cleared(state, Date.now()));
  }

  // Whether the workspace skips runners that aren't working (on unless turned off), read again
  // after a minute. A new pick reads it with the workspace (decide). The read is shared, so it only
  // gets short retries, and each caller goes on asking until its own deadline: a claimed relay's
  // pick longer than the alarm.
  private skipsUnhealthy(workspaceId: string) {
    const read = () =>
      withoutOutlasting(async () => {
        const [row] = await createDb(this.env.DB)
          .select({ skip: schema.workspace.skipUnhealthyRunners })
          .from(schema.workspace)
          .where(eq(schema.workspace.id, workspaceId))
          .limit(1);
        return row?.skip !== false;
      });
    return retryRepeatable(
      () => this.skipSetting.get(workspaceId, SPEND_TTL_MS, read),
      "workspace",
    );
  }

  // Every machine failing jobs in setup or skipped for it, by machine id.
  private async machineHealth() {
    const stored = await this.ctx.storage.list<MachineHealth>({ prefix: MACHINE_HEALTH_KEY });
    return new Map(
      [...stored].map(([key, state]) => [key.slice(MACHINE_HEALTH_KEY.length), state]),
    );
  }

  /**
   * A job of this workspace finished on a machine: one that got past setup clears the machine, one
   * that failed in setup (or with a full disk) counts toward skipping it.
   */
  async machineJobEnded(machineId: string, outcome: MachineOutcome): Promise<void> {
    const id = MACHINE_HEALTH_KEY + machineId;
    const state = await this.ctx.storage.get<MachineHealth>(id);
    if (!state && outcome.passed) return;
    const next = afterJob(state, outcome, Date.now());
    if (next) await this.ctx.storage.put(id, next);
    else await this.ctx.storage.delete(id);
    if (state?.trippedAt != null || next?.trippedAt != null)
      await this.tellMachine(machineId, next);
    const workspaceId = this.ctx.id?.name;
    if ((next?.trippedAt == null) === (state?.trippedAt == null)) {
      // Still skipped, but for another reason, such as a full disk after failed setups.
      if (workspaceId && next?.trippedAt != null && next.cause !== state?.cause)
        await updateMachineCause(
          createDb(this.env.DB),
          workspaceId,
          machineId,
          unhealthyCauseText(next),
        );
      return;
    }
    const healthy = next?.trippedAt == null;
    this.log.info(
      "machine.health_changed",
      healthy ? "machine recovered" : "machine skipped for failing jobs in setup",
      { machineId, healthy, cause: next?.cause },
    );
    // Opens (or clears) the issue that emails the workspace's owners and admins
    // (src/operator/machine-issues.ts).
    if (workspaceId)
      await recordOutcomes(createDb(this.env.DB), [
        machineIssue(workspaceId, machineId, next ? unhealthyCauseText(next) : undefined),
      ]);
  }

  /**
   * What an API provider answered when a ProviderRunner asked it for a runner at queue time,
   * counted toward the provider's backoff, which the pick checks before routing to it.
   */
  async providerAnswered(
    provider: string,
    refused: ProviderRefusal | null,
    retryAfterSeconds?: number | null,
  ) {
    this.providerBackoff.record(provider, refused, Date.now(), retryAfterSeconds);
  }

  /** Whether the pick skips an API provider now, for a job already queued that needs another one. */
  async providerBackingOff(provider: string): Promise<boolean> {
    return this.providerBackoff.blocked(provider);
  }

  /**
   * What the jobs in line wait for: the full machines, and each job's steps that couldn't take it
   * either (unknown for a re-run or one sent back in line), newest first.
   */
  async line(): Promise<{ machineIds: string[]; jobs: LineEntry[] }> {
    const [stored, told] = await Promise.all([
      this.ctx.storage.list<WaitingJob>({ prefix: WAIT_KEY }),
      this.ctx.storage.get<WaitingTold>(WAITING_TOLD_KEY),
    ]);
    const jobs = waitingLine([...stored.values()], Date.now())
      .filter((entry) => !entry.parked)
      .toReversed();
    return {
      machineIds: jobs.length > 0 ? Object.keys(told?.machines ?? {}) : [],
      jobs: jobs.slice(0, LINE_MAX).map(({ job, passed }) => ({ repo: job.repo, passed })),
    };
  }

  /** The machines the Router skips now, by machine id, for the Runners page. */
  async unhealthyMachines(): Promise<Record<string, UnhealthyMachine>> {
    const skipped: Record<string, UnhealthyMachine> = {};
    for (const [machineId, { trippedAt, cause, failures, retryAt }] of await this.machineHealth())
      if (trippedAt !== null) skipped[machineId] = { cause, failures, retryAt };
    return skipped;
  }

  /**
   * "Try again now": the machine's next job goes as its trial, without waiting for the timer. It
   * stays listed until a job gets past setup there.
   */
  async clearMachineHealth(machineId: string): Promise<void> {
    const id = MACHINE_HEALTH_KEY + machineId;
    const state = await this.ctx.storage.get<MachineHealth>(id);
    if (state?.trippedAt == null) return;
    const next = { ...state, retryAt: Date.now(), trialAt: null };
    await this.ctx.storage.put(id, next);
    await this.tellMachine(machineId, next);
  }

  // Tells the machine whether this workspace skips it and until when, so RelayRunner for Mac can
  // say jobs won't come (MachineLink.setSkipped). Routing goes on if it can't be told.
  private async tellMachine(machineId: string, state: MachineHealth | null) {
    const workspaceId = this.ctx.id?.name;
    if (!workspaceId) return;
    const skip =
      state?.trippedAt != null
        ? { cause: state.cause, failures: state.failures, retryAt: state.retryAt }
        : null;
    try {
      await this.env.MACHINE_LINK.getByName(machineId).setSkipped(machineId, workspaceId, skip);
    } catch (error) {
      this.log.warn("router.skip_not_sent", "skip not sent to machine", { machineId, error });
    }
  }

  // A route to a free machine with the job's labels whose sharing takes the job, else why none
  // could (unavailableMachines), or null.
  //
  // The slow reads (D1, GitHub, each machine's live status) happen first, with nothing locked, so
  // one workspace's picks run side by side and a slow GitHub call holds up only its own pick. Only
  // the choice and the route that reserves the machine run one at a time (reserve), against the
  // routes as they stand then, so two picks can't both take the same machine.
  //
  // A machine whose jobs keep failing in setup sits the pick out unless it's due its trial job
  // (src/routing/machine-health.ts), or `ignoreHealth`.
  private async pickMachine(
    job: PickedJob,
    {
      rerun,
      waiting,
      ignoreHealth = false,
      runners: only = job.machineRunners,
      queue = false,
      fallback = false,
    }: {
      rerun?: Rerun;
      waiting?: Waiting;
      ignoreHealth?: boolean;
      runners?: MachineRunners;
      // Every machine was full: queue the job on a busy runner added from GitHub (queueTarget).
      queue?: boolean;
      // A later step could take the job (hasLaterStep).
      fallback?: boolean;
    } = {},
  ): Promise<MachinePick> {
    const db = createDb(this.env.DB);
    const health = ignoreHealth ? new Map<string, MachineHealth>() : await this.machineHealth();
    const machines = await db
      .select({
        id: schema.machine.id,
        name: schema.machine.name,
        os: schema.machine.os,
        arch: schema.machine.arch,
        isolatedOs: schema.machine.isolatedOs,
        isolatedArch: schema.machine.isolatedArch,
        cpuCores: schema.machine.cpuCores,
        vmCpus: schema.machine.vmCpus,
        pausedAt: schema.machine.pausedAt,
        source: schema.machine.source,
        installationId: schema.machine.installationId,
        githubRunnerId: schema.machine.githubRunnerId,
        githubRepositoryId: schema.machine.githubRepositoryId,
        routingLabel: schema.machine.routingLabel,
        githubLabels: schema.machine.githubLabels,
        sharing: schema.machine.sharing,
        ownerName: schema.user.name,
        ownerGithubId: schema.account.accountId,
      })
      .from(schema.machine)
      .leftJoin(schema.user, eq(schema.user.id, schema.machine.userId))
      // The owner's GitHub account, which `only_me` matches the job's starters against.
      .leftJoin(
        schema.account,
        and(
          eq(schema.account.userId, schema.machine.userId),
          eq(schema.account.providerId, "github"),
        ),
      )
      .where(
        and(
          // Its members' connected machines, wherever they enrolled them, and its own adopted
          // runners (#318). A connected machine can be in several workspaces, each with its own
          // Router, so reserve below also takes the machine's own hold (MachineLink.reserve).
          inWorkspace(db, job.workspaceId),
          isNull(schema.machine.revokedAt),
          or(
            isNotNull(schema.machine.tokenHash),
            and(eq(schema.machine.source, "github"), isNotNull(schema.machine.routingLabel)),
          ),
        ),
      );
    // An org runner only serves its own org's repos, so a runner added from another
    // installation never fits this job, and a repo runner only serves its own repo. An owner
    // with two GitHub accounts linked would list a machine twice: keep its first row.
    const seen = new Set<string>();
    // A re-run or a waiting job keeps its `rr-<id>` label, which only a connected machine's minted
    // runner carries.
    // A Self-hosted step narrowed to personal or shared runners sees only those.
    const fits = machines
      .filter((machine) => !seen.has(machine.id) && Boolean(seen.add(machine.id)))
      .filter((machine) => !only || machineRunnersOf(machine) === only)
      .filter(
        (machine) =>
          machine.source !== "github" ||
          (!rerun &&
            !waiting &&
            machine.installationId === job.installationId &&
            (machine.githubRepositoryId === null ||
              machine.githubRepositoryId === job.repositoryId)),
      );
    const pool = fits.map((machine) => ({
      id: machine.id,
      name: machine.name,
      labels:
        machine.source === "github"
          ? matchLabels(parseStoredLabels(machine.githubLabels))
          : machineLabels(machine),
      isolatedLabels: isolatedLabels(machine),
      ...machineCpus(machine),
      paused: machine.pausedAt !== null,
      sharing: machine.sharing,
      ownerGithubId: githubId(machine.ownerGithubId),
      ownerName: machine.ownerName,
    }));
    // Paused machines can't be picked, so there's no need to ask for their live status.
    // Nor for those whose sharing won't take this job. A machine this Router already holds may
    // still have a free slot, so held ones are asked too (reserve counts them under the lock).
    const admitted = fits.filter(
      (machine) =>
        machine.pausedAt === null &&
        admits(
          pool.find((entry) => entry.id === machine.id)!,
          job,
        ),
    );
    // A connected machine shared with anyone only takes the job if its owner can read the repo.
    // A runner added from GitHub is the org's own, already limited by its runner group. Only
    // machines with the job's labels are asked about, since no other could take it anyway.
    const readable = await Promise.all(
      admitted.map((machine) => {
        const entry = pool.find((e) => e.id === machine.id)!;
        if (machine.source === "github" || !needsOwnerAccess(entry, job)) return true;
        if (!fitsLabels(entry, machineWant(job))) return false;
        return this.ownerCanRead(machine.id, entry.ownerGithubId ?? null, job);
      }),
    );
    const now = Date.now();
    // The ones with the job's labels that are skipped for failing jobs in setup, and those due
    // their trial job.
    const unhealthy: MachineUnhealthy[] = [];
    const trials = new Map<string, MachineHealth>();
    const live = admitted.filter((machine, index) => {
      if (readable[index] !== true) return false;
      const state = health.get(machine.id);
      const gate = machineGate(state, now);
      if (gate === "trial") trials.set(machine.id, state!);
      if (gate !== "skip") return true;
      const entry = pool.find((e) => e.id === machine.id)!;
      if (fitsLabels(entry, machineWant(job))) unhealthy.push(unhealthyOf(state!, entry.name));
      return false;
    });
    const added = live.filter((machine) => machine.source === "github");
    const [orgRunners, repoRunners] = await Promise.all([
      added.some((machine) => machine.githubRepositoryId === null) ? this.orgRunners(job) : null,
      added.some((machine) => machine.githubRepositoryId !== null) ? this.repoRunners(job) : null,
    ]);
    const runners = orgRunners === "rate_limited" ? null : orgRunners;
    const repoList = repoRunners === "rate_limited" ? null : repoRunners;
    // GitHub's API limit kept a machine out of this pick: when nothing else takes the job, the
    // pick says so instead of reporting no idle machine.
    const rateLimited =
      orgRunners === "rate_limited" ||
      repoRunners === "rate_limited" ||
      readable.includes("rate_limited");
    // Each added runner GitHub listed, and where it's registered, for a pool label (poolRunners).
    const listed = new Map<string, ListedRunner>();
    const candidates: Candidate[] = await Promise.all(
      live.map(async (machine): Promise<Candidate> => {
        const { ownerName: _, ...base } = pool.find((entry) => entry.id === machine.id)!;
        if (machine.source !== "github")
          return { ...base, ...(await this.env.MACHINE_LINK.getByName(machine.id).status()) };
        // A repo runner has no runner group: it takes its own repo's jobs, which fits checked.
        const runner = (machine.githubRepositoryId === null ? runners?.runners : repoList)?.find(
          (r) => r.id === machine.githubRunnerId,
        );
        if (runner)
          listed.set(machine.id, {
            runner,
            scope: addedRunnerScope(machine, job.repo.split("/")[0], job.repo)!,
          });
        return {
          ...base,
          ...runnerStatus(runner, runner && runners?.access.get(runner.id), {
            id: job.repositoryId,
            private: job.private,
          }),
        };
      }),
    );
    await this.markClaimedByQueued(db, job, candidates, live, runners);
    const routingLabels = new Map(fits.map((m) => [m.id, m.routingLabel ?? undefined]));
    // The OS of each machine's two places, for the route to say where its job goes.
    const places = new Map(fits.map((m) => [m.id, { host: m.os, vm: m.isolatedOs }]));
    const label = await this.poolRunners(job, candidates, listed);
    const scopes = new Map([...listed.values()].map(({ scope }) => [scopeKey(scope), scope]));
    const shared = label ? { label, scopes: [...scopes.values()] } : undefined;
    const reserved = await this.reserve(
      job,
      candidates,
      routingLabels,
      places,
      rerun,
      waiting,
      trials,
      queue,
      shared,
      fallback,
    );
    if (reserved) return reserved;
    if (rateLimited) return { rateLimited: true };
    // A re-run whose machines are offline or paused could still be taken once one is back, so it
    // waits in line (Router.reroute) instead of being refused like a re-run nothing fits.
    if (
      rerun &&
      pool.some((machine) => fitsLabels(machine, machineWant(job)) && admits(machine, job))
    )
      return { offline: true };
    if (unhealthy.length > 0) return { unhealthy };
    return unavailableMachines(pool, machineWant(job), job);
  }

  // An idle runner added from GitHub takes any job queued on its labels, not only routed ones, so
  // one GitHub is about to give an older queued job counts as busy here (claimedByQueued). Without
  // this, a runner that just went idle gets picked and the routed job waits behind that job.
  private async markClaimedByQueued(
    db: Db,
    job: PickedJob,
    candidates: Candidate[],
    live: {
      id: string;
      source: string;
      githubRunnerId: number | null;
      githubRepositoryId: number | null;
    }[],
    runners: { access: Map<number, GroupAccess | null> } | null | undefined,
  ) {
    const idle: IdleAdded[] = live.flatMap((machine) => {
      const candidate = candidates.find((c) => c.id === machine.id)!;
      if (machine.source !== "github" || !candidate.online || candidate.state !== "idle") return [];
      return [
        {
          machine: candidate,
          repositoryId: machine.githubRepositoryId,
          access:
            machine.githubRunnerId === null ? null : runners?.access.get(machine.githubRunnerId),
        },
      ];
    });
    if (idle.length === 0) return;
    // Not waited for: the runners' idle status above would be out of date by then.
    const queued = await withoutOutlasting(() =>
      queuedJobs(db, job.installationId, Date.now()),
    ).catch((error) => {
      this.log.warn("router.queued_jobs_unread", "queued jobs not read", { error });
      return [];
    });
    const claimed = claimedByQueued(idle, queued, (machine) =>
      fitsLabels(machine, machineWant(job)),
    );
    for (const candidate of candidates) if (claimed.has(candidate.id)) candidate.state = "busy";
    if (claimed.size > 0)
      this.log.info(
        "router.claimed_by_queued",
        "idle runners GitHub is about to give queued jobs",
        {
          machineIds: [...claimed],
        },
      );
  }

  // When every machine that fits a job is a runner added from GitHub, puts one label on all of
  // them (poolLabel) for the job to ask for, so whichever is free first takes it. The relay answers
  // only after this, so the runners carry the label before the job asks for it. When GitHub
  // refuses the label on any of them, undefined, and the job goes to one runner's own label.
  private async poolRunners(
    job: PickedJob,
    candidates: Candidate[],
    listed: Map<string, ListedRunner>,
  ): Promise<string | undefined> {
    const ready = readyMachines(candidates, machineWant(job), job);
    if (ready.length < 2 || !ready.every((machine) => listed.has(machine.id))) return undefined;
    const label = await poolLabel(
      job.installationId,
      ready.map((machine) => machine.id),
    );
    // Picks that ask at once share one try, for the same reason `first` goes before the rest.
    const labelling =
      this.labelling.get(label) ??
      this.labelRunners(job, label, ready, listed).finally(() => this.labelling.delete(label));
    this.labelling.set(label, labelling);
    return (await labelling) ? label : undefined;
  }

  // Adds a pool label to its runners. False when GitHub refuses it on any of them.
  private async labelRunners(
    job: PickedJob,
    label: string,
    ready: Candidate[],
    listed: Map<string, ListedRunner>,
  ): Promise<boolean> {
    let token: Promise<string> | undefined;
    const add = async (machine: Candidate) => {
      const { runner, scope } = listed.get(machine.id)!;
      if (hasLabels(runner.labels, [label])) return true;
      try {
        token ??= appInstallationToken(this.env, job.installationId);
        await addRunnerLabels(await token, scope, runner.id, [label]);
        // The cached list shows it from now on, so the next queued job doesn't add it again.
        runner.labels.push(label);
        return true;
      } catch (error) {
        this.log.warn("router.pool_label_not_added", "pool label not added to runner", {
          machineId: machine.id,
          error,
        });
        return false;
      }
    };
    // GitHub answers 500 "Failed to create label" when several runners are given a label it hasn't
    // seen at the same time, so the first one creates it.
    const [first, ...rest] = ready;
    if (!(await add(first!))) return false;
    return (await Promise.all(rest.map(add))).every(Boolean);
  }

  // Chooses among the candidates and stores the route that holds the chosen machine, one pick at a
  // time. The only I/O is storage and the chosen machine's MachineLink hold, so the lock is held
  // for milliseconds. When none has a free slot, the full ones that fit (fullMachines), else null.
  private reserve(
    job: PickedJob,
    candidates: Candidate[],
    routingLabels: Map<string, string | undefined>,
    places: Map<string, { host: string | null; vm: string | null }>,
    rerun?: Rerun,
    waiting?: Waiting,
    // Machines due a trial job: the one chosen is marked as having its trial out.
    trials?: Map<string, MachineHealth>,
    queue = false,
    // The pool of the added runners that fit the job (poolRunners).
    shared?: Pool,
    fallback = false,
  ): Promise<MachinePick | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const routes = await this.routes(now);
      // Checked again under the lock: another job may have taken the route since.
      const prior = rerun && routes.find((r) => r.id === rerun.routeId);
      if (rerun && !mayReroute(prior, rerun)) return null;
      // Read again under the lock: another drain may have given the waiting job a machine since,
      // or its `queued` webhook said which job it is (claim).
      const waitingNow = waiting
        ? await this.ctx.storage.get<WaitingJob>(WAIT_KEY + waiting.id)
        : undefined;
      if (waiting && (!waitingNow || waitingNow.parked)) return null;
      const held = heldSlots(routes, now);
      const picked = lastPicked(routes);
      const routeId = rerun?.routeId ?? waiting?.id ?? job.routeId ?? newRouteId();
      // The job behind the route, when it's already queued (a re-run, or a waiting job claimed).
      const jobId = rerun?.jobId ?? waitingNow?.jobId;
      // A re-run tries the machine it ran on first, then any other that fits. So does a retry,
      // unless it's meant for another runner: then the machine it failed on goes last.
      const failedOn = job.retry?.failedMachineId;
      const avoid = waitingNow?.avoid ?? (job.retry?.runner === "other" ? failedOn : undefined);
      const preferredId = prior?.machineId ?? (avoid ? undefined : failedOn);
      const preferred = candidates.filter((c) => c.id === preferredId);
      const others = candidates.filter((c) => c.id !== avoid);
      const avoided = candidates.filter((c) => c.id === avoid);
      const choose = (from: Candidate[], taken: HeldSlots) =>
        chooseMachine(from, taken, picked, machineWant(job), job);
      // This Router's held routes count against each machine's slots, and a machine whose
      // MachineLink refused the hold counts as full.
      const withTaken = (taken: Set<string>): HeldSlots =>
        new Map([...held, ...[...taken].map((id) => [id, Infinity] as const)]);
      let refused = new Set<string>();
      // A connected machine may also be in other workspaces, so its own MachineLink holds a slot
      // for this route too, counting every workspace's holds: if the others took the last slot,
      // try the next machine. A runner added from GitHub belongs to one installation, so to this
      // workspace alone, and the lock here is enough.
      let machine = await chooseAndHold(
        (taken) => {
          refused = taken;
          return (
            choose(preferred, withTaken(taken)) ??
            choose(others, withTaken(taken)) ??
            choose(avoided, withTaken(taken))
          );
        },
        async (candidate) =>
          routingLabels.get(candidate.id) !== undefined ||
          this.env.MACHINE_LINK.getByName(candidate.id).reserve({
            routeId,
            workspaceId: job.workspaceId,
          }),
      );
      if (!machine) {
        const full = fullMachines(candidates, withTaken(refused), machineWant(job), job);
        if (!full) return null;
        const ready = readyMachines(candidates, machineWant(job), job);
        const added = (m: Candidate) => routingLabels.get(m.id) !== undefined;
        machine = queue ? queueTarget(ready, added, held, picked) : null;
        if (!machine) return { full, machineIds: ready.map((m) => m.id) };
      }
      // A job for runners added from GitHub asks for their pool label, idle or busy, so GitHub
      // hands it to whichever is free first: an idle runner can still go to a job queued on its
      // plain labels first. The route holds the one chosen, to spread jobs across the pool.
      const own = routingLabels.get(machine.id);
      const routingLabel = own && (shared?.label ?? own);
      const isolated = runsIsolated(machine, machineWant(job), job.github);
      const os = places.get(machine.id)?.[isolated ? "vm" : "host"];
      const route: StoredRoute = {
        id: routeId,
        machineId: machine.id,
        machineName: machine.name,
        installationId: job.installationId,
        repo: job.repo,
        repositoryId: job.repositoryId,
        runId: job.runId,
        createdAt: now,
        // A re-run's or claimed waiting job is already queued, so it claims the route here.
        state: jobId === undefined ? "reserved" : "dispatched",
        ...(jobId !== undefined && { jobId }),
        ...((rerun ?? waitingNow)?.runAttempt !== undefined && {
          runAttempt: (rerun ?? waitingNow)!.runAttempt,
        }),
        ...(routingLabel ? { routingLabel } : { job }),
        ...(routingLabel && {
          unstarted: {
            runAttempt: job.runAttempt ?? 1,
            fallback: fallback && !shared,
            ...(shared && { scopes: shared.scopes }),
          },
        }),
        ...(waitingNow?.requeues && { requeues: waitingNow.requeues }),
        ...(os ? { os } : {}),
        ...(isolated ? { isolated: true } : {}),
      };
      await this.ctx.storage.put(ROUTE_KEY + route.id, route);
      if (waiting) await this.ctx.storage.delete(WAIT_KEY + waiting.id);
      const trial = trials?.get(machine.id);
      if (trial) {
        await this.ctx.storage.put(MACHINE_HEALTH_KEY + machine.id, { ...trial, trialAt: now });
        this.log.info("machine.health_trial", "trial job for a machine failing jobs in setup", {
          machineId: machine.id,
        });
      }
      return routingLabel ?? routeLabel(route.id);
    });
  }

  // The job's org's self-hosted runners, read within the last few seconds, with their group access
  // (cached), or null when GitHub can't be reached (`rate_limited` when it refused for the API
  // limit): added runners then sit this pick out. A personal account has none.
  private async orgRunners(
    job: PickedJob,
  ): Promise<
    { runners: GitHubRunner[]; access: Map<number, GroupAccess> } | null | "rate_limited"
  > {
    const org = job.repo.split("/")[0];
    try {
      // A personal account has no org runners, only repo runners (repoRunners).
      const scope = await installationRunnerScope(
        createDb(this.env.DB),
        job.installationId,
        job.repo,
      );
      if (scope.kind === "repo") return { runners: [], access: new Map() };
      const runners = await this.runnerList(PICK_RUNNER_LIST_TTL_MS, job.installationId, {
        kind: "org",
        org,
      });
      const readAccess = async () =>
        fetchGroupAccess(await appInstallationToken(this.env, job.installationId), org, runners);
      let access = await this.groupAccess.get(job.installationId, GROUP_ACCESS_TTL_MS, readAccess);
      // A runner added since: read the groups again.
      if (!runners.every((runner) => access.has(runner.id))) {
        this.groupAccess.forget(job.installationId);
        access = await this.groupAccess.get(job.installationId, GROUP_ACCESS_TTL_MS, readAccess);
      }
      return { runners, access };
    } catch (error) {
      return runnersUnavailable(job, error);
    }
  }

  // The runners registered on the job's own repo, read within the last few seconds, or as
  // orgRunners when GitHub can't be reached.
  private async repoRunners(job: PickedJob): Promise<GitHubRunner[] | null | "rate_limited"> {
    try {
      return await this.runnerList(PICK_RUNNER_LIST_TTL_MS, job.installationId, {
        kind: "repo",
        repo: job.repo,
      });
    } catch (error) {
      return runnersUnavailable(job, error);
    }
  }

  /**
   * Claims the route a pick made to a runner added from GitHub, for the `queued` job that carries
   * the runner's label: same machine, repo and run, not yet claimed by another job. Nothing is
   * minted; GitHub delivers the job to the runner. Null when no route fits (the label was used by
   * hand, or the route expired). A redelivery returns the same route.
   */
  async claimRunner(machineId: string, job: QueuedJob): Promise<Route | null> {
    return this.claimAdded((route) => route.machineId === machineId && !onPool(route), job);
  }

  /** As claimRunner, for a job queued on a pool label several added runners share. */
  async claimPool(label: string, job: QueuedJob): Promise<Route | null> {
    return this.claimAdded((route) => route.routingLabel === label, job);
  }

  private async claimAdded(matches: (route: Route) => boolean, job: QueuedJob) {
    const now = Date.now();
    const routes = (await this.routes(now))
      .filter((route) => matches(route) && route.state !== "done")
      .filter((route) => canClaim(route, job))
      // The job's own claim first (a redelivery), then the oldest open route.
      .sort(
        (a, b) =>
          Number(b.jobId === job.jobId) - Number(a.jobId === job.jobId) ||
          a.createdAt - b.createdAt,
      );
    const route = routes[0];
    if (!route) return null;
    const claimed: StoredRoute = { ...route, jobId: job.jobId, state: "dispatched" };
    // A redelivery keeps the time the job first queued.
    const watch = route.unstarted && route.unstarted.queuedAt === undefined;
    if (watch)
      claimed.unstarted = { ...route.unstarted!, queuedAt: now, checkAt: now + ADDED_CHECK_MS };
    await this.ctx.storage.put(ROUTE_KEY + route.id, claimed);
    if (watch) await this.wakeIn(ADDED_CHECK_MS);
    return claimed;
  }

  /**
   * Ends the route a job on an added runner claimed, once GitHub says the job started (or
   * finished): the runner's own busy status covers it from then on. Returns the machine id when a
   * route matched, for the Activity page.
   */
  async releaseRunnerJob(machineId: string, job: QueuedJob): Promise<string | null> {
    const route = await this.releaseAdded((r) => r.machineId === machineId && !onPool(r), job);
    return route ? machineId : null;
  }

  /** As releaseRunnerJob, for a job on a pool label. True when a route matched. */
  async releasePoolJob(label: string, job: QueuedJob): Promise<boolean> {
    return Boolean(await this.releaseAdded((r) => r.routingLabel === label, job));
  }

  /**
   * Someone paused a runner added from GitHub: the jobs queued on its own label that it hasn't
   * started end with the reason, so automatic retries route them again elsewhere. Its label is
   * already off the runner (machines.ts pauseAddedRunner), so it can't take them meanwhile. A job
   * whose queued webhook comes later is ended when it does (webhook-queue.ts trackRunnerJob).
   */
  async runnerPaused(machineId: string): Promise<void> {
    const routes = (await this.routes(Date.now())).filter(
      (route) =>
        route.machineId === machineId &&
        route.state !== "done" &&
        route.routingLabel !== undefined &&
        !onPool(route),
    );
    if (routes.length === 0) return;
    await this.ctx.storage.put(
      Object.fromEntries(routes.map((r) => [ROUTE_KEY + r.id, { ...r, state: "done" }])),
    );
    await Promise.all(
      routes.flatMap((route) => (route.jobId === undefined ? [] : [this.end(route, "paused")])),
    );
  }

  private async releaseAdded(matches: (route: Route) => boolean, job: QueuedJob) {
    const routes = await this.routes(Date.now());
    const route = routes.find((r) => matches(r) && r.jobId === job.jobId);
    if (route && route.state !== "done")
      await this.ctx.storage.put(ROUTE_KEY + route.id, { ...route, state: "done" });
    return route;
  }

  /**
   * The route a queued `rr-<id>` job may run on, or null when the label is unknown, expired, or
   * belongs to another repo, run or job. Claiming again with the same job returns the route again,
   * so a redelivered webhook can retry the hand-off. Once its machine has reported on the job, there
   * is nothing to hand off (queuedAgain).
   */
  async claim(routeId: string, job: QueuedJob): Promise<Route | "waiting" | "already_sent" | null> {
    // A job still waiting for a machine: drain sends it once a machine takes it.
    const waited = await this.claimWaiting(routeId, job);
    if (waited === null) return null;
    if (waited) {
      await this.drain();
      return waited;
    }
    const route = await this.ctx.storage.get<Route>(ROUTE_KEY + routeId);
    if (!route || Date.now() - route.createdAt > ROUTE_TTL_MS) return null;
    // A route to an added GitHub runner is claimed by the runner's own label (claimRunner).
    if (route.routingLabel || !canClaim(route, job)) return null;
    if (route.state === "done")
      return route.jobId === job.jobId ? this.queuedAgain(route, job.jobId) : null;
    const claimed: Route = {
      ...route,
      jobId: job.jobId,
      state: route.state === "reserved" ? "dispatched" : route.state,
    };
    await this.ctx.storage.put(ROUTE_KEY + routeId, claimed);
    return claimed;
  }

  // GitHub queues a job with an `environment:` twice: once when it's created, and again once the
  // environment's rules let it go, by when its machine may have started its runner. That runner takes
  // the job. If it's over, such as after a long approval, the job goes back in line for another.
  private async queuedAgain(route: Route, jobId: number): Promise<"waiting" | "already_sent"> {
    const link = this.env.MACHINE_LINK.getByName(route.machineId);
    if (await link.stillSent(route.id, jobId)) return "already_sent";
    // A redelivered webhook's job may have run since, so GitHub is asked before it gets a runner.
    const token = () => appInstallationToken(this.env, route.installationId);
    if (!(await jobStillQueued(createDb(this.env.DB), token, route.repo, jobId)))
      return "already_sent";
    const queued = await this.ctx.blockConcurrencyWhile(async () => {
      const current = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + route.id);
      // Another delivery put it back in line first, and it may have a new runner already.
      if (!current?.job || current.state !== "done" || current.createdAt !== route.createdAt)
        return false;
      await link.forgetSent(route.id);
      // Its place in line starts now: an approval can take most of ROUTE_TTL_MS.
      await this.backInLine(current, {
        ...waitingFrom(current, current.job),
        queuedAt: Date.now(),
      });
      return true;
    });
    if (!queued) return "already_sent";
    await clearJobMachine(createDb(this.env.DB), jobId, route.machineId);
    this.log.info("router.requeued", "job back in line: queued again after its runner was over", {
      routeId: route.id,
      machineId: route.machineId,
      jobId,
      reason: "queued_again",
    });
    await this.drain();
    return "waiting";
  }

  // Notes which job a waiting route's label went to, so drain sends it once a machine takes it.
  // Undefined when the route isn't waiting, null when the job isn't its run's. Under the same lock
  // as reserve, so a machine taking the job meanwhile can't miss which job it is; only a waiting
  // route takes the lock.
  private async claimWaiting(routeId: string, job: QueuedJob) {
    if (!(await this.ctx.storage.get(WAIT_KEY + routeId))) return undefined;
    // Outside the lock: the name only labels the job in its machines' queue.
    const named = await jobName(createDb(this.env.DB), job.jobId).catch(() => undefined);
    return this.ctx.blockConcurrencyWhile(async () => {
      const waiting = await this.ctx.storage.get<WaitingJob>(WAIT_KEY + routeId);
      if (!waiting) return undefined;
      // Its `completed` webhook can come before its `queued` one.
      if (!canClaim(waiting, job) || waiting.parked?.includes(job.jobId)) return null;
      await this.ctx.storage.put(WAIT_KEY + routeId, {
        ...waiting,
        ...named,
        jobId: job.jobId,
        parked: undefined,
      });
      return "waiting" as const;
    });
  }

  /**
   * Routes a re-run job again on its old `rr-<id>` label. "Re-run failed jobs" doesn't re-run the
   * relay, so the job comes back on the label the earlier attempt's pick answered, whose route is
   * done or expired. When that pick was this run's (earlierPick), the route is made again under the
   * same id for this job, with that pick's inputs and this attempt's starters: the machine it ran
   * on if that one is free, else any machine the relay's labels and sharing allow. Returns the
   * claimed route, "waiting" when every machine that fits is full, offline or paused (it waits in
   * line like a new pick, and drain ends it if none comes back), or null when the label wasn't this
   * run's pick, no machine's labels and sharing allow the job, or another job of this attempt
   * already did.
   */
  async reroute(
    routeId: string,
    queued: QueuedJob & {
      runAttempt: number;
      workspaceId: string;
      installationId: number;
      repo: string;
    },
  ): Promise<Route | "waiting" | null> {
    const { runAttempt, installationId, repo: fullName } = queued;
    if (runAttempt <= 1) return null;
    const db = createDb(this.env.DB);
    const key = { repositoryId: queued.repositoryId, runId: queued.runId, runAttempt };
    const [pick, repo, usual] = await Promise.all([
      earlierPick(db, { ...key, label: routeLabel(routeId) }),
      findRepo(db, installationId, fullName),
      resolveRunnerOrder(db, queued.workspaceId, queued.repositoryId),
    ]);
    if (!pick || !repo) return null;
    // A re-run keeps to the kind of machine the order its pick walked takes now, when it takes only
    // one: its relay's router config's, else the usual one. A router config removed since
    // takes any.
    const order = pick.router
      ? (await routerConfigOrder(db, queued.workspaceId, pick.router))?.order
      : usual.order;
    const machineRunners = order && orderMachineRunners(order);
    const rerun: Rerun = {
      routeId,
      jobId: queued.jobId,
      ...key,
      pickedAttempt: pick.runAttempt,
    };
    const stored = await this.ctx.storage.get<Route>(ROUTE_KEY + routeId);
    if (!mayReroute(stored, rerun)) return null;
    // Sharing only needs who started the run, which the pick knows: `only_me` takes any re-run of
    // its owner's run, whoever re-ran it (admits). Who re-ran it is known only once this attempt's
    // workflow_run arrives, which can come after the `queued` webhook; until then it's null.
    const starters = await runStartersForJobs(db, [key], new Map([[jobKey(key), pick]]), jobKey);
    const job: PickedJob = {
      workspaceId: queued.workspaceId,
      installationId,
      repositoryId: repo.id,
      repo: fullName,
      runId: queued.runId,
      private: repo.private,
      ...pick.inputs,
      startedBy: pick.startedBy,
      triggeredBy: starters.get(jobKey(key))?.triggeredBy ?? null,
      runAttempt,
      ...(machineRunners && { machineRunners }),
    };
    const startedAt = Date.now();
    const answered = await this.pickMachine(job, {
      rerun,
      ignoreHealth: !(await this.skipsUnhealthy(job.workspaceId)),
    });
    const logRerun = (result: "routed" | "waiting" | "no_runner") =>
      baseLog[result === "no_runner" ? "warn" : "info"]("routing.decision", `re-run ${result}`, {
        workspaceId: job.workspaceId,
        installationId,
        repo: fullName,
        runId: queued.runId,
        jobId: queued.jobId,
        runAttempt,
        rerun: true,
        result,
        step: "machine",
        runnerKind: "machine",
        routeId,
        reason: result === "routed" ? undefined : "no_machine",
        private: job.private,
        decideMs: Date.now() - startedAt,
      });
    // Every machine that fits is full, or offline or paused (one may be back soon: a deploy drops
    // every machine's socket for a moment): the re-run waits in line on its label, like a new
    // pick. drain ends it once no machine that fits has been online for NO_MACHINE_GIVE_UP_MS.
    if (
      answered &&
      typeof answered !== "string" &&
      ("full" in answered || "offline" in answered || "rateLimited" in answered)
    ) {
      const waiting: WaitingJob = {
        id: routeId,
        queuedAt: Date.now(),
        repositoryId: queued.repositoryId,
        runId: queued.runId,
        jobId: queued.jobId,
        runAttempt,
        job,
      };
      // Checked again under the lock: another job of this attempt may have taken the route since.
      const queuedNow = await this.ctx.blockConcurrencyWhile(async () => {
        const now = Date.now();
        const prior = (await this.routes(now)).find((route) => route.id === routeId);
        if (!mayReroute(prior, rerun)) return false;
        await this.ctx.storage.put(WAIT_KEY + routeId, waiting);
        return true;
      });
      if (!queuedNow) return null;
      await this.wakeIn(WAIT_POLL_MS);
      logRerun("waiting");
      return "waiting";
    }
    if (typeof answered !== "string") {
      logRerun("no_runner");
      return null;
    }
    logRerun("routed");
    return (await this.ctx.storage.get<Route>(ROUTE_KEY + routeId)) ?? null;
  }

  /**
   * The machine a route sent `job` to, without claiming anything: for the Activity page, when a
   * job's later webhooks arrive before (or without) its `queued` one. Null when the route is
   * unknown, expired, or belongs to another repo, run or job.
   */
  async machineFor(routeId: string, job: QueuedJob): Promise<string | null> {
    const route = await this.ctx.storage.get<Route>(ROUTE_KEY + routeId);
    if (!route || Date.now() - route.createdAt > ROUTE_TTL_MS || !canClaim(route, job)) return null;
    return route.machineId;
  }

  /**
   * Whether the Router still has `job` in hand on its `rr-<routeId>` label, for the orphaned job
   * sweep (src/routing/orphaned-jobs.ts): it waits in line for a machine slot (full machines are not stuck),
   * a live route can still be claimed by it or just was, or its machine has a runner for it that may
   * still be connecting to GitHub.
   */
  async holds(routeId: string, job: QueuedJob): Promise<boolean> {
    const now = Date.now();
    const [waiting, route] = await Promise.all([
      this.ctx.storage.get<WaitingJob>(WAIT_KEY + routeId),
      this.ctx.storage.get<Route>(ROUTE_KEY + routeId),
    ]);
    if (waiting && now - waiting.queuedAt <= ROUTE_TTL_MS && canClaim(waiting, job)) return true;
    if (!route || now - route.createdAt > ROUTE_TTL_MS || !canClaim(route, job)) return false;
    if (route.state === "reserved") return true;
    return (
      (route.state === "dispatched" && now - route.createdAt <= HAND_OFF_MS) ||
      this.env.MACHINE_LINK.getByName(route.machineId).connecting(routeId, job.jobId)
    );
  }

  // A sandbox step's pick: a label made for the job, that label with the pool's count when the
  // workspace's pool is full, or null when the workspace hasn't connected the provider.
  private async sandboxPick(db: Db, job: PickedJob, key: string, cpus: number) {
    const { workspaceId } = job;
    if (key === BALANCE_KEY) return this.balancePick(db, job, cpus);
    if (!isSandboxProvider(key)) return null;
    const max = await sandboxAdapter(key).limit(db, workspaceId, this.env);
    if (max === null) return null;
    const label = sandboxLabel(key, cpus, job.routeId ?? newRouteId());
    const running = await this.sandboxesHeld(key);
    return running >= max ? { label, full: { running, max } } : label;
  }

  // The Balance step's pick: the first of its providers that takes the job, else why they
  // couldn't, or null when RelayRunner can reach none or the workspace doesn't have the `provider-api`
  // flag, so turning the flag off stops a saved step too. Turning off a provider's Balance method (Admin ›
  // Providers) takes it out. Each job of a relay that routes several (`batch`) is picked on its own; one
  // no provider takes once it's queued stays failed, since re-running the relay would re-run them all.
  // A relay that names one provider (balanceTestProvider) gets only that one, whatever its switch or the
  // flag says: the Balance step is only in its order in our own workspaces.
  private async balancePick(db: Db, job: PickedJob, cpus: number): ReturnType<SandboxPick> {
    const only = balanceTestProvider(job.router);
    if (!only && !(await isWorkspaceFlagOn(this.env, "provider-api", job.workspaceId))) return null;
    const runners = this.env.PROVIDER_RUNNER;
    if (!runners) return null;
    const providers = only ? [only] : balanceStepProviders(await loadCatalog(db)).map((p) => p.id);
    let refused: Awaited<ReturnType<SandboxPick>> = null;
    for (const id of providers) {
      const size = leaseCpus(id, cpus);
      if (size === null) {
        refused ??= { refused: { outcome: "cannot_serve", code: "no_size" } };
        continue;
      }
      const picked = {
        ...job,
        runAttempt: job.runAttempt ?? 1,
        ...(only && { only: true as const }),
      };
      const pick = await apiProviderPick(this.env, db, id, picked, cpus, {
        // The provider is asked once GitHub queues the job, by the label's ProviderRunner.
        route: (route) => runners.getByName(route.label).route(route),
        backoff: this.providerBackoff,
        fits: (_provider, workspace) => holdFits(db, workspace),
      });
      if (typeof pick === "string") return pick;
      refused = pick ?? refused;
    }
    return refused;
  }

  // The sandboxes this workspace's picks have sent to a provider that haven't ended yet. A hold its
  // runner never released (the job never queued) stops counting once no sandbox could still be
  // waiting or running for it.
  private async sandboxesHeld(key: SandboxProviderId) {
    const now = Date.now();
    const held = await this.ctx.storage.list<SandboxHold>({ prefix: SANDBOX_KEY });
    const stale = [...held].filter(([, hold]) => now - hold.at > SANDBOX_HOLD_MS).map(([k]) => k);
    await this.deleteKeys(stale);
    return [...held.values()].filter(
      (hold) => hold.provider === key && now - hold.at <= SANDBOX_HOLD_MS,
    ).length;
  }

  /** A sandbox job's runner is done with its sandbox (it ended, or never started): frees its slot. */
  async releaseSandbox(label: string): Promise<void> {
    await this.ctx.storage.delete(SANDBOX_KEY + label);
  }

  /**
   * Stops a route holding its machine. MachineLink calls this when the machine reports in, and gets
   * back the job the route was claimed by.
   */
  async release(routeId: string): Promise<number | undefined> {
    const route = await this.ctx.storage.get<Route>(ROUTE_KEY + routeId);
    if (route && route.state !== "done")
      await this.ctx.storage.put(ROUTE_KEY + routeId, { ...route, state: "done" });
    // A job ending may free a slot for one that waits.
    if ((await this.ctx.storage.list({ prefix: WAIT_KEY, limit: 1 })).size > 0)
      await this.wakeIn(1_000);
    return route?.jobId;
  }

  /**
   * Wipes every route kept for the workspace. Operator deletes call this (src/operator/admin-delete.ts):
   * expired routes are only dropped when the Router is called again, which a deleted workspace's
   * never is.
   */
  async purge(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  // Every route still kept, after dropping the expired ones.
  private async routes(now: number) {
    const stored = await this.ctx.storage.list<StoredRoute>({ prefix: ROUTE_KEY });
    const expired = [...stored].filter(([, r]) => now - r.createdAt > ROUTE_TTL_MS).map(([k]) => k);
    // delete() takes at most 128 keys at a time.
    if (expired.length) await this.ctx.storage.delete(expired.slice(0, 128));
    return [...stored.values()].filter((r) => now - r.createdAt <= ROUTE_TTL_MS);
  }
}

// Logs a failed runner list read for a pick: `rate_limited` when GitHub refused for the API limit.
function runnersUnavailable(job: PickedJob, error: unknown) {
  baseLog.warn("github.runners_unavailable", "github runners unavailable", {
    workspaceId: job.workspaceId,
    installationId: job.installationId,
    repo: job.repo,
    rateLimited: error instanceof GitHubRateLimitError,
    error,
  });
  return error instanceof GitHubRateLimitError ? ("rate_limited" as const) : null;
}

// The machines a live route still holds.
// Better Auth keeps a GitHub account's id as text.
function githubId(accountId: string | null): number | null {
  const id = Number(accountId);
  return accountId && Number.isSafeInteger(id) && id > 0 ? id : null;
}

// Which machines a waiting job can use, as far as its line order goes: the same labels, repo and
// starters fit the same machines.
function wantsKey(job: PickedJob): string {
  return JSON.stringify([
    job.machineRunners,
    job.machine,
    job.cpus,
    job.repositoryId,
    job.startedBy?.id,
    job.triggeredBy?.id,
  ]);
}

// A route's job as a waiting entry, keeping its place in line and how often it was requeued.
function waitingFrom(route: StoredRoute, job: PickedJob): WaitingJob {
  return {
    id: route.id,
    queuedAt: route.createdAt,
    repositoryId: route.repositoryId,
    runId: route.runId,
    ...(route.jobId !== undefined && { jobId: route.jobId }),
    ...(route.runAttempt !== undefined && { runAttempt: route.runAttempt }),
    job,
    ...(route.requeues && { requeues: route.requeues }),
  };
}

/**
 * The `routing.decision` line: one per routing decision, the wide event routing dashboards count.
 * `result` is `routed`, `waiting` (every machine that fits is full, so the job waits for a slot)
 * or `no_runner`; `reason` is the skip that mattered most when it didn't route; `step` is the
 * runner order's step that took it.
 */
function logDecision(job: PickedJob, decision: RouteDecision, decideMs: number) {
  const routed = decision.runner !== null;
  const result = !routed ? "no_runner" : decision.waited ? "waiting" : "routed";
  const step = routed ? decision.step : undefined;
  const fields = {
    result,
    step,
    runnerKind:
      step === undefined ? undefined : step === "machine" || step === "github" ? step : "provider",
    // A machine route's label is per route; other runners' labels are worth grouping by.
    runner: routed && step !== "machine" ? decision.runner : undefined,
    routeId:
      routed && step === "machine"
        ? (routeIdFromLabels([decision.runner]) ?? undefined)
        : undefined,
    // A waiting job's machines are full; waitingDecision drops that skip from the list.
    reason:
      result === "waiting"
        ? "machine_full"
        : result === "no_runner"
          ? (topSkip(decision.skipped)?.reason ?? "not_configured")
          : undefined,
    skipped: decision.skipped.map(({ key, reason }) => `${key}:${reason}`),
    lastResort: decision.skipped.some((step) => step.lastResort),
    ownOrder: Boolean(decision.ownOrder),
    ...(decision.router && { router: decision.router }),
    retry: Boolean(job.retry),
    private: job.private,
    size: job.size,
    runAttempt: job.runAttempt,
    decideMs,
  };
  if (result === "no_runner") baseLog.warn("routing.decision", "no runner for the job", fields);
  else baseLog.info("routing.decision", `job ${result}`, fields);
}
