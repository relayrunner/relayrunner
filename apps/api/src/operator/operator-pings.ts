/**
 * Tells operators about early-access milestones in Slack (OPERATOR_SLACK_WEBHOOK_URL).
 *
 * Most pings go out as they happen, through the operator-pings queue (src/operator/ping-queue.ts):
 * a new signup, an App install, a workspace's first machine and its first run on a machine, its
 * first run on each cloud provider other than GitHub,
 * someone's first use of the Mac app, a provider evaluation started, feedback sent, and an uninstall.
 * Installs and uninstalls wait a couple of minutes, so related ones go out together
 * (src/operator/install-pings.ts). The code
 * that writes the row queues a message naming it; handleOperatorPingBatch reads the row back,
 * renders the ping and posts it. A failed post retries with backoff. Each ping is keyed by what it's
 * about (operator_ping_sent), so a repeated message, or a second machine arriving, posts nothing.
 *
 * One ping is about a stretch of time, so the 15-minute cron (wrangler.jsonc `triggers`) still
 * reads it from D1 for the window that just ended: runs that couldn't be routed. A reason that may
 * be ours (a provider outage, GitHub rate limits, a pick that failed oddly) is rolled up per
 * workspace and told once a day; the workspace's own limits or setup get one heads-up the first
 * time each reason stops its jobs in a month.
 *
 * Our own workspaces (internalWorkspaceIds) and operators' own signups are left out, so our own
 * testing stays quiet. So are test accounts that aren't operators, by GitHub user id
 * (OPERATOR_PINGS_IGNORE_GITHUB_IDS): their signups, their personal account's install, and
 * workspaces where everyone is a test account or an operator.
 */
import { relaysPerWindow } from "@relayrunner/activity";
import { PLANS } from "@relayrunner/billing";
import { HOSTED_PROVIDER_IDS, providerName } from "@relayrunner/providers";
import { type SignupSource, sourceName } from "@relayrunner/signup-source";
import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { type Db, createDb, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { clip } from "./feedback.ts";
import { parseGithubIds, testUserIds } from "./test-accounts.ts";
import { deliverWebhookEvents } from "./event-webhooks.ts";
import { feedbackBot, postFeedback } from "./slack-feedback.ts";
import { feedbackRoutine, fireRoutine, triageText } from "./feedback-routine.ts";
import { internalWorkspaceIds } from "./internal-workspaces.ts";
import { readBalance } from "../balance.ts";
import { usdText } from "./grant-credit.ts";
import {
  esc,
  githubLink,
  opsSlack,
  type OperatorNotice,
  postToWebhook,
  slackLink,
  workspaceLink,
} from "./notify.ts";
import { groupText, postInstallGroup } from "./install-pings.ts";
import { accountTypeOf, dropInstallPing, type Uninstall } from "./install-ping-queue.ts";
import { FIRST_FRESH_MS, type OperatorPingMessage } from "./ping-queue.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { leadReason, setupReason } from "../reports/unroutable.ts";
import { noRunnerLead } from "../routing/routing.ts";
import { dashboardUrl } from "../email.ts";
import { log } from "../log.ts";
import { signupSources } from "../signup-source.ts";
import { DAY_MS, HOUR_MS, utcDayKey } from "../time.ts";

export const PING_WINDOW_MS = 15 * 60 * 1000;

const D1_OVERLOAD_DOCS = "relayrunner/relayrunner/blob/main/docs/observability.md#d1-overloads";

const MACHINE_ARRIVALS = ["machine.enrolled", "machine.connected"];

/**
 * The test accounts' users, and the workspaces that are only theirs: everyone in it is a test
 * account or an operator, it's a test account's personal install, or, before members sync, a test
 * account installed it.
 */
export async function testAccounts(db: Db, githubIds: number[]) {
  if (githubIds.length === 0) return { users: new Set<string>(), workspaces: new Set<string>() };
  const users = await testUserIds(db, githubIds);
  const [members, installs] = await Promise.all([
    db
      .select({
        workspaceId: schema.workspaceMember.workspaceId,
        userId: schema.workspaceMember.userId,
        role: schema.user.role,
      })
      .from(schema.workspaceMember)
      .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId)),
    db
      .select({
        id: schema.workspace.id,
        accountId: schema.githubInstallation.accountId,
        installerGithubId: schema.githubInstallation.installerGithubId,
        members: sql<number>`(select count(*) from ${schema.workspaceMember} where ${schema.workspaceMember.workspaceId} = ${schema.workspace.id})`,
      })
      .from(schema.workspace)
      .innerJoin(
        schema.githubInstallation,
        eq(schema.githubInstallation.id, schema.workspace.installationId),
      ),
  ]);
  const workspaces = new Set<string>();
  for (const [workspaceId, rows] of Map.groupBy(members, (row) => row.workspaceId)) {
    if (
      rows.some((row) => users.has(row.userId)) &&
      rows.every((row) => users.has(row.userId) || row.role === "operator")
    )
      workspaces.add(workspaceId);
  }
  for (const install of installs) {
    if (
      githubIds.includes(install.accountId) ||
      (Number(install.members) === 0 &&
        install.installerGithubId !== null &&
        githubIds.includes(install.installerGithubId))
    )
      workspaces.add(install.id);
  }
  return { users, workspaces };
}

export interface Exclusions {
  // Our own workspaces and the test accounts' workspaces.
  ours: Set<string>;
  // The test accounts' users.
  testUsers: Set<string>;
}

/** What the pings leave out: our own workspaces, and test accounts by GitHub id. */
export async function loadExclusions(db: Db, ignoredGithubIds: number[]): Promise<Exclusions> {
  const tests = await testAccounts(db, ignoredGithubIds);
  return {
    ours: new Set([...(await internalWorkspaceIds(db)), ...tests.workspaces]),
    testUsers: tests.users,
  };
}

/** Which kind of operator notice a queued ping is, for where it goes (notify.ts). */
function noticeKind(
  message: Exclude<OperatorPingMessage, { kind: "event_delivery" | "feedback_triage" }>,
): OperatorNotice {
  switch (message.kind) {
    case "feedback":
      return "feedback";
    case "usage_limited":
      return "usage-limit";
    case "d1_overload":
      return "d1-overload";
    case "outsized":
      return "outsized";
    case "long_waits":
      return "long-waits";
    case "credit_granted":
      return "grant";
    case "balance_funded":
    case "payment_reversed":
    case "plan_changed":
      return "funding";
    default:
      return "milestone";
  }
}

/** The operator_ping_sent key for a queued ping, or null for one that isn't deduplicated. */
export function pingKey(message: OperatorPingMessage): string | null {
  switch (message.kind) {
    case "signup":
    case "mac_app":
      return `${message.kind}:${message.userId}`;
    case "install":
    case "first_machine":
    case "first_machine_run":
      return `${message.kind}:${message.workspaceId}`;
    case "first_cloud_run":
      return `first_cloud_run:${message.workspaceId}:${message.provider}`;
    case "evaluation":
      return `evaluation:${message.evaluationId}`;
    case "feedback":
    case "feedback_triage":
      return `${message.kind}:${message.feedbackId}`;
    case "usage_limited":
      return `usage_limited:${message.workspaceId}:${message.day}${message.soft ? ":soft" : ""}`;
    case "outsized":
    case "long_waits":
      return `${message.kind}:${message.workspaceId}:${message.day}`;
    case "credit_granted":
      return `credit_granted:${message.creditId}`;
    case "balance_funded":
      return `balance_funded:${message.creditId}`;
    case "payment_reversed":
      return `payment_reversed:${message.objectId}:${message.reason}`;
    case "plan_changed":
      return `plan_changed:${message.subscriptionId}:${message.change}:${message.at}`;
    case "d1_overload":
      return `d1_overload:${Math.floor(message.at / HOUR_MS)}`;
    case "text":
    case "event_delivery":
    case "install_group":
      return null;
  }
}

/** How a signup ping says where someone came from. The values come from links anyone can write. */
function sourceText(source: SignupSource) {
  const from = sourceName(source);
  const campaign = source.utm_campaign ? ` (campaign ${esc(source.utm_campaign)})` : "";
  const page = source.page ? `, arrived on ${esc(source.page)}` : "";
  return from === "direct" ? `, source unknown${page}` : `, from ${esc(from)}${campaign}${page}`;
}

/** What jobs on a runner order step wait for, such as "self-hosted machines". */
function waitedFor(step: string) {
  if (step === "machine") return "self-hosted machines";
  if (step === "github") return "GitHub-hosted runners";
  if (step === "unknown") return "a runner"; // the pick named no step
  return `${esc(providerName(step))} runners`;
}

/** A workspace's name for a ping, or null when it's gone or one of ours. */
async function workspaceName(db: Db, workspaceId: string, exclusions: () => Promise<Exclusions>) {
  const name = await anyWorkspaceName(db, workspaceId);
  if (name === null || (await exclusions()).ours.has(workspaceId)) return null;
  return name;
}

/** A workspace's name, ours included, or null when it's gone. */
async function anyWorkspaceName(db: Db, workspaceId: string) {
  const [workspace] = await db
    .select({ name: schema.workspace.name })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  return workspace?.name ?? null;
}

/**
 * The Slack text for a queued ping, or null when there's nothing to say: the row is gone, it's
 * ours or a test account's, or it isn't a first. `exclusions` is loaded only when needed.
 */
export async function renderOperatorPing(
  db: Db,
  message: OperatorPingMessage,
  now: number,
  exclusions: () => Promise<Exclusions>,
  dashboard?: string,
): Promise<string | null> {
  const named = (id: string, name: string) => workspaceLink({ id, name }, dashboard);
  const n = (value: number) => value.toLocaleString("en-US");
  const fresh = (at: Date) => at.getTime() >= now - FIRST_FRESH_MS;
  switch (message.kind) {
    case "text":
      return message.text;

    case "d1_overload": {
      const time = new Date(message.at).toISOString().slice(11, 16);
      return `:warning: The database (D1) was overloaded at ${time} UTC and turned queries away. Most reads and queued work retry by themselves. ${githubLink(D1_OVERLOAD_DOCS, "How to find the query behind it")}. Later overloads this hour aren't posted.`;
    }

    // handleOperatorPingBatch delivers these before rendering: one goes to a webhook, and the other
    // posts several held pings together.
    case "event_delivery":
    case "install_group":
      return null;

    // Every grant, our own workspaces included: it's money, and the other operators should see it.
    case "credit_granted": {
      const credit = schema.balanceCredit;
      const [grant] = await db
        .select({
          workspaceId: credit.workspaceId,
          workspace: schema.workspace.name,
          amountMicros: credit.amountMicros,
          operator: schema.user.name,
          email: schema.user.email,
        })
        .from(credit)
        .leftJoin(schema.workspace, eq(schema.workspace.id, credit.workspaceId))
        .leftJoin(schema.user, eq(schema.user.id, credit.createdBy))
        .where(eq(credit.id, message.creditId))
        .limit(1);
      if (!grant) return null;
      const who = grant.operator
        ? `*${esc(grant.operator)}* (${esc(grant.email ?? "")})`
        : "An operator";
      const where = named(grant.workspaceId, grant.workspace ?? grant.workspaceId);
      return `:moneybag: ${who} granted ${usdText(grant.amountMicros)} of balance credit to ${where}: ${esc(clip(message.reason, 300))}`;
    }

    // Every payment, our own workspaces included: it's money coming in.
    case "balance_funded": {
      const credit = schema.balanceCredit;
      const [funded] = await db
        .select({
          workspaceId: credit.workspaceId,
          workspace: schema.workspace.name,
          amountMicros: credit.amountMicros,
          source: credit.source,
          member: schema.user.name,
          email: schema.user.email,
        })
        .from(credit)
        .leftJoin(schema.workspace, eq(schema.workspace.id, credit.workspaceId))
        .leftJoin(schema.user, eq(schema.user.id, credit.createdBy))
        .where(eq(credit.id, message.creditId))
        .limit(1);
      if (!funded) return null;
      const where = named(funded.workspaceId, funded.workspace ?? funded.workspaceId);
      const amount = usdText(funded.amountMicros);
      const now = `Its balance is now ${usdText((await readBalance(db, funded.workspaceId)).balanceMicros)}.`;
      if (funded.source === "auto_top_up")
        return `:repeat: ${where}'s auto top-up charged ${amount} to its saved card. ${now}`;
      const who = funded.member
        ? `*${esc(funded.member)}* (${esc(funded.email ?? "")})`
        : "A member";
      return `:moneybag: ${who} added ${amount} to ${where}'s balance. ${now}`;
    }

    // Every refund and dispute, our own workspaces included: it's money going back.
    case "payment_reversed": {
      const where = message.workspaceId
        ? named(
            message.workspaceId,
            (await anyWorkspaceName(db, message.workspaceId)) ?? message.workspaceId,
          )
        : `customer ${esc(message.customerId ?? "unknown")}`;
      const amount = usdText(message.amountCents * 10_000);
      const what = message.balance ? "top-up" : "plan payment";
      const balance =
        message.balance && message.workspaceId
          ? ` Its balance is now ${usdText((await readBalance(db, message.workspaceId)).balanceMicros)}.`
          : "";
      const due = message.dueBy
        ? ` Evidence is due ${new Date(message.dueBy * 1000).toISOString().slice(0, 10)}.`
        : "";
      switch (message.reason) {
        case "refund":
          return `:leftwards_arrow_with_hook: Refunded ${amount} of a ${what} for ${where}.${message.balance ? " It came off the balance and auto top-up is off." : ""}${balance}`;
        case "dispute":
          return `:rotating_light: A ${amount} ${what} for ${where} was disputed. Stripe took the money back.${message.balance ? " It came off the balance and auto top-up is off." : ""}${balance}${due} Respond in Stripe.`;
        case "inquiry":
          return `:mag: The bank opened an inquiry on a ${amount} ${what} for ${where}. Nothing was taken yet.${due} Respond in Stripe.`;
        case "dispute_won":
          return `:white_check_mark: Won the dispute on a ${amount} ${what} for ${where}.${message.balance ? " The money went back on the balance." : ""}${balance}`;
        case "dispute_lost":
          return `:x: Lost the dispute on a ${amount} ${what} for ${where}.${balance}`;
      }
    }

    // Every subscription, our own workspaces included: it's money coming in, or about to stop.
    case "plan_changed": {
      const where = named(
        message.workspaceId,
        (await anyWorkspaceName(db, message.workspaceId)) ?? message.workspaceId,
      );
      const plan = PLANS[message.plan].name;
      switch (message.change) {
        case "subscribed": {
          const price =
            message.amountCents === null
              ? ""
              : ` for ${usdText(message.amountCents * 10_000)} a month`;
          return `:credit_card: ${where} subscribed to ${plan}${price}.${message.status === "trialing" ? " The first payment is when their trial ends." : ""}`;
        }
        case "canceled": {
          const ends = message.endsAt ? ` It ends ${utcDayKey(message.endsAt)}.` : "";
          return `:calendar: ${where} canceled ${plan}.${ends}`;
        }
        case "resumed":
          return `:repeat: ${where} kept ${plan} after canceling. It renews again.`;
        case "ended":
          return `:x: ${where}'s ${plan} subscription ended. Stripe has it as ${esc(message.status)}.`;
      }
    }

    case "usage_limited": {
      const name = await workspaceName(db, message.workspaceId, exclusions);
      if (!name) return null;
      if (message.soft)
        return `:chart_with_upwards_trend: ${named(message.workspaceId, name)} passed its soft limit of ${relaysPerWindow(message)}: its jobs keep routing`;
      return `:no_entry: ${named(message.workspaceId, name)} passed its limit of ${relaysPerWindow(message)}: its jobs run on GitHub-hosted until the window resets`;
    }

    case "outsized": {
      const name = await workspaceName(db, message.workspaceId, exclusions);
      if (!name) return null;
      // A ping queued before routed counts existed has nothing to compare.
      if (message.routed === undefined) return null;
      const share = Math.round((message.routed / message.totalRouted) * 100);
      return `:elephant: ${named(message.workspaceId, name)} routed ${share}% of all routed jobs in the last 24 hours (${n(message.routed)} of ${n(message.totalRouted)}; ${n(message.jobs)} jobs seen in all)`;
    }

    case "long_waits": {
      const name = await workspaceName(db, message.workspaceId, exclusions);
      if (!name) return null;
      const share = Math.round((message.over15m / message.jobs) * 100);
      const hour = message.over1h ? ` ${n(message.over1h)} waited over an hour.` : "";
      const never = message.neverRan ? ` ${n(message.neverRan)} never started.` : "";
      return `:hourglass_flowing_sand: ${named(message.workspaceId, name)} may be having trouble: ${n(message.over15m)} of ${n(message.jobs)} routed jobs (${share}%) waited over 15 minutes in the last 24 hours, mostly for ${waitedFor(message.step)}.${hour}${never}`;
    }

    case "signup": {
      const [user] = await db
        .select({
          id: schema.user.id,
          name: schema.user.name,
          email: schema.user.email,
          role: schema.user.role,
        })
        .from(schema.user)
        .where(eq(schema.user.id, message.userId))
        .limit(1);
      if (!user || user.role === "operator" || (await exclusions()).testUsers.has(user.id))
        return null;
      const source = (await signupSources(db, [user.id])).get(user.id);
      return `:wave: New signup: *${esc(user.name)}* (${esc(user.email)})${source ? sourceText(source) : ""}`;
    }

    // An install that couldn't be held for its group (install-ping-queue.ts).
    case "install":
      return groupText(
        db,
        [{ kind: "install", workspaceId: message.workspaceId, sender: null, enterprise: null }],
        async () => (await exclusions()).ours,
        dashboard,
        now,
      );

    // The workspace's first machine: its earliest arrival, while that's fresh.
    case "first_machine": {
      const events = schema.activityEvent;
      const [arrival] = await db
        .select({
          workspace: schema.workspace.name,
          data: events.data,
          occurredAt: events.occurredAt,
          deviceModel: schema.machine.deviceModel,
          os: schema.machine.os,
          source: schema.machine.source,
        })
        .from(events)
        .innerJoin(schema.workspace, eq(schema.workspace.id, events.workspaceId))
        .leftJoin(schema.machine, eq(schema.machine.id, events.machineId))
        .where(
          and(eq(events.workspaceId, message.workspaceId), inArray(events.type, MACHINE_ARRIVALS)),
        )
        .orderBy(asc(events.occurredAt), asc(events.id))
        .limit(1);
      if (
        !arrival ||
        !fresh(arrival.occurredAt) ||
        (await exclusions()).ours.has(message.workspaceId)
      )
        return null;
      const name =
        typeof arrival.data.machineName === "string" ? arrival.data.machineName : "a machine";
      const about = [arrival.deviceModel, arrival.os].filter(Boolean).join(", ");
      const what =
        arrival.source === "github" ? "first self-hosted runner added" : "first machine connected";
      return `:computer: ${named(message.workspaceId, arrival.workspace)}: ${what}, ${esc(name)}${about ? ` (${esc(about)})` : ""}`;
    }

    // The workspace's first run routed to a machine, while that's fresh.
    case "first_machine_run": {
      const decisions = schema.routeDecision;
      const [run] = await db
        .select({
          workspace: schema.workspace.name,
          repository: schema.githubRepository.fullName,
          runId: decisions.runId,
          startedBy: decisions.startedByLogin,
          createdAt: decisions.createdAt,
        })
        .from(decisions)
        .innerJoin(schema.workspace, eq(schema.workspace.id, decisions.workspaceId))
        .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, decisions.repositoryId))
        .where(and(eq(decisions.step, "machine"), eq(decisions.workspaceId, message.workspaceId)))
        .orderBy(asc(decisions.createdAt), asc(decisions.id))
        .limit(1);
      if (!run || !fresh(run.createdAt) || (await exclusions()).ours.has(message.workspaceId))
        return null;
      const where = run.repository
        ? ` in ${githubLink(`${run.repository}/actions/runs/${run.runId}`, run.repository)}`
        : "";
      const who = run.startedBy ? `, started by ${esc(run.startedBy)}` : "";
      return `:tada: ${named(message.workspaceId, run.workspace)}: first run routed to a machine${where}${who}`;
    }

    // The workspace's first run routed to this cloud provider, while that's fresh. An evaluation's
    // runs don't count: starting one has its own ping.
    case "first_cloud_run": {
      const decisions = schema.routeDecision;
      const notEvaluation = isNull(schema.evaluation.id);
      const fromEvaluation = and(
        eq(schema.evaluation.repositoryId, decisions.repositoryId),
        eq(schema.evaluation.runId, decisions.runId),
      );
      const [run] = await db
        .select({
          workspace: schema.workspace.name,
          repository: schema.githubRepository.fullName,
          runId: decisions.runId,
          startedBy: decisions.startedByLogin,
          createdAt: decisions.createdAt,
        })
        .from(decisions)
        .innerJoin(schema.workspace, eq(schema.workspace.id, decisions.workspaceId))
        .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, decisions.repositoryId))
        .leftJoin(schema.evaluation, fromEvaluation)
        .where(
          and(
            eq(decisions.step, message.provider),
            eq(decisions.workspaceId, message.workspaceId),
            notEvaluation,
          ),
        )
        .orderBy(asc(decisions.createdAt), asc(decisions.id))
        .limit(1);
      if (!run || !fresh(run.createdAt) || (await exclusions()).ours.has(message.workspaceId))
        return null;
      // Whether an earlier run went to another cloud provider, or this is their first.
      const [earlier] = await db
        .select({ id: decisions.id })
        .from(decisions)
        .leftJoin(schema.evaluation, fromEvaluation)
        .where(
          and(
            eq(decisions.workspaceId, message.workspaceId),
            inArray(decisions.step, [...HOSTED_PROVIDER_IDS]),
            ne(decisions.step, message.provider),
            lt(decisions.createdAt, run.createdAt),
            notEvaluation,
          ),
        )
        .limit(1);
      const where = run.repository
        ? ` in ${githubLink(`${run.repository}/actions/runs/${run.runId}`, run.repository)}`
        : "";
      const first = earlier ? "" : " (first cloud runner)";
      const who = run.startedBy ? `, started by ${esc(run.startedBy)}` : "";
      return `:cloud: ${named(message.workspaceId, run.workspace)}: first run routed to *${esc(providerName(message.provider))}*${first}${where}${who}`;
    }

    // Someone's first Mac app hello (mac_app_first_use, written by MachineLink). Quiet for
    // operators and test accounts, and when the machine only takes jobs in our own workspaces.
    case "mac_app": {
      const [first] = await db
        .select({
          userId: schema.macAppFirstUse.userId,
          machineId: schema.macAppFirstUse.machineId,
          version: schema.macAppFirstUse.macAppVersion,
          person: schema.user.name,
          role: schema.user.role,
          machine: schema.machine.name,
          deviceModel: schema.machine.deviceModel,
        })
        .from(schema.macAppFirstUse)
        .innerJoin(schema.user, eq(schema.user.id, schema.macAppFirstUse.userId))
        .leftJoin(schema.machine, eq(schema.machine.id, schema.macAppFirstUse.machineId))
        .where(eq(schema.macAppFirstUse.userId, message.userId))
        .limit(1)
        .catch((error: unknown) => {
          if (isMissingTable(error)) return [];
          throw error;
        });
      if (!first || first.role === "operator") return null;
      const { ours, testUsers } = await exclusions();
      if (testUsers.has(first.userId)) return null;
      const workspaces = first.machineId
        ? await db
            .select({ id: schema.workspace.id, name: schema.workspace.name })
            .from(schema.machineWorkspace)
            .innerJoin(
              schema.workspace,
              eq(schema.workspace.id, schema.machineWorkspace.workspaceId),
            )
            .where(eq(schema.machineWorkspace.machineId, first.machineId))
        : [];
      const theirs = workspaces.filter((workspace) => !ours.has(workspace.id));
      if (workspaces.length > 0 && theirs.length === 0) return null;
      const on = first.machine
        ? ` on ${esc(first.machine)}${first.deviceModel ? ` (${esc(first.deviceModel)})` : ""}`
        : "";
      const where = theirs.length
        ? ` for ${theirs.map((workspace) => named(workspace.id, workspace.name)).join(", ")}`
        : "";
      return `:apple: *${esc(first.person)}* started using the Mac app ${esc(first.version)}${on}${where}`;
    }

    // A provider evaluation started (src/reports/evaluations.ts). Quiet for our own workspaces,
    // and when an operator or a test account started it.
    case "evaluation": {
      const [evaluation] = await db
        .select({
          workspaceId: schema.evaluation.workspaceId,
          workspace: schema.workspace.name,
          provider: schema.evaluation.provider,
          vcpus: schema.evaluation.vcpus,
          runs: schema.evaluation.runs,
          repository: schema.evaluation.repositoryFullName,
          workflowPath: schema.evaluation.workflowPath,
          workflowName: schema.evaluation.workflowName,
          startedById: schema.evaluation.startedById,
          person: schema.user.name,
          role: schema.user.role,
        })
        .from(schema.evaluation)
        .innerJoin(schema.workspace, eq(schema.workspace.id, schema.evaluation.workspaceId))
        .leftJoin(schema.user, eq(schema.user.id, schema.evaluation.startedById))
        .where(eq(schema.evaluation.id, message.evaluationId))
        .limit(1);
      if (!evaluation || evaluation.role === "operator") return null;
      const { ours, testUsers } = await exclusions();
      if (ours.has(evaluation.workspaceId)) return null;
      if (evaluation.startedById && testUsers.has(evaluation.startedById)) return null;
      const workflow = githubLink(
        `${evaluation.repository}/blob/HEAD/${evaluation.workflowPath}`,
        `${evaluation.repository} › ${evaluation.workflowName ?? evaluation.workflowPath}`,
      );
      const who = evaluation.person ? `, started by ${esc(evaluation.person)}` : "";
      return `:test_tube: ${named(evaluation.workspaceId, evaluation.workspace)} started evaluating *${esc(providerName(evaluation.provider))}* (${evaluation.vcpus} vCPU, ${evaluation.runs} runs) on ${workflow}${who}`;
    }

    // Feedback from the dashboard, an agent (send_feedback), a machine (`relayrunner feedback`, the
    // Mac app's crash reports) or an email to the feedback inbox. Already cleaned and redacted when
    // it was saved. Quiet for operators and test accounts.
    case "feedback": {
      const row = await feedbackRow(db, message.feedbackId, exclusions);
      return row && feedbackText(row, dashboard);
    }

    // Plain text for the triage routine, not Slack's mrkdwn.
    case "feedback_triage": {
      const row = await feedbackRow(db, message.feedbackId, exclusions);
      return row && triageText(message.feedbackId, row);
    }
  }
}

/**
 * A piece of feedback with who sent it and from where, or null when it's gone or an operator's or
 * a test account's.
 */
async function feedbackRow(db: Db, feedbackId: string, exclusions: () => Promise<Exclusions>) {
  const [row] = await db
    .select({
      source: schema.feedback.source,
      category: schema.feedback.category,
      summary: schema.feedback.summary,
      details: schema.feedback.details,
      tool: schema.feedback.tool,
      page: schema.feedback.page,
      userId: schema.feedback.userId,
      person: schema.user.name,
      email: schema.user.email,
      role: schema.user.role,
      workspaceId: schema.workspace.id,
      workspace: schema.workspace.name,
      agent: schema.oauthClient.name,
      machine: schema.machine.name,
      senderAddress: schema.feedbackEmail.address,
      senderName: schema.feedbackEmail.name,
      messageId: schema.feedbackEmail.messageId,
    })
    .from(schema.feedback)
    .leftJoin(schema.feedbackEmail, eq(schema.feedbackEmail.feedbackId, schema.feedback.id))
    .leftJoin(schema.user, eq(schema.user.id, schema.feedback.userId))
    .leftJoin(schema.workspace, eq(schema.workspace.id, schema.feedback.workspaceId))
    .leftJoin(schema.oauthClient, eq(schema.oauthClient.clientId, schema.feedback.clientId))
    .leftJoin(schema.machine, eq(schema.machine.id, schema.feedback.machineId))
    .where(eq(schema.feedback.id, feedbackId))
    .limit(1);
  if (!row || row.role === "operator") return null;
  if (row.userId && (await exclusions()).testUsers.has(row.userId)) return null;
  return row;
}

export type FeedbackRow = NonNullable<Awaited<ReturnType<typeof feedbackRow>>>;

// Enough of a long message (a crash report's stack) to read in the channel; the email has it all.
const FEEDBACK_PING_CHARS = 1500;

/** Finds an email in the reader's own Gmail by its Message-ID. */
function gmailSearch(messageId: string) {
  return `https://mail.google.com/mail/#search/${encodeURIComponent(`rfc822msgid:${messageId}`)}`;
}

function feedbackText(row: FeedbackRow, dashboard?: string) {
  const from = row.person
    ? `*${esc(row.person)}*${row.email ? ` (${esc(row.email)})` : ""}`
    : row.senderAddress
      ? row.senderName
        ? `*${esc(row.senderName)}* (${esc(row.senderAddress)})`
        : `*${esc(row.senderAddress)}*`
      : "someone anonymous";
  const via =
    row.source === "agent"
      ? ` through ${row.agent ? `*${esc(row.agent)}*` : "an agent"}`
      : row.source === "machine"
        ? ` from ${row.machine ? `the machine ${esc(row.machine)}` : "a machine"}`
        : row.source === "email"
          ? ` by ${row.messageId ? slackLink(gmailSearch(row.messageId), "email") : "email"}`
          : "";
  const about = [
    row.workspaceId &&
      row.workspace &&
      `in ${workspaceLink({ id: row.workspaceId, name: row.workspace }, dashboard)}`,
    row.page && `on ${esc(row.page)}`,
    row.source !== "dashboard" && row.category !== "other" && esc(row.category),
    row.tool && `tool ${esc(row.tool)}`,
  ].filter(Boolean);
  // A person's message is all in details (its first line is the summary); an agent's summary and an
  // email's subject are their own line.
  const body =
    (row.source === "agent" || row.source === "email") && row.details
      ? `${row.summary}\n${row.details}`
      : (row.details ?? row.summary);
  const quote = esc(clip(body, FEEDBACK_PING_CHARS))
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `:speech_balloon: Feedback from ${from}${via}${about.length ? `, ${about.join(", ")}` : ""}\n${quote}`;
}

/**
 * The operator-pings queue's consumer: renders each message and posts it to Slack. A ping with a
 * key is claimed in operator_ping_sent before it's posted, so a repeat posts nothing; a failed post
 * gives the claim back and retries with backoff, until the queue's max_retries drops it. Without
 * an ops Slack for their kind (notify.ts), messages are dropped. `feedback_triage` goes to the feedback triage
 * routine instead (feedback-routine.ts), and is dropped unless that's set up.
 */
export async function handleOperatorPingBatch(
  batch: MessageBatch<OperatorPingMessage>,
  env: Env,
  now = Date.now(),
  fetcher: typeof fetch = fetch,
) {
  const routine = feedbackRoutine(env);
  const bot = feedbackBot(env);
  const db = createDb(env.DB);
  // Where a message goes: the triage routine for `feedback_triage`; feedback as the Slack bot when
  // it's set up (slack-feedback.ts), so a ✅ on it can mark it addressed; the ops Slack for the rest
  // when their kind goes there (notify.ts). Null when that destination isn't set up.
  const deliver = (message: Exclude<OperatorPingMessage, { kind: "event_delivery" }>) => {
    if (message.kind === "feedback_triage")
      return routine ? (text: string) => fireRoutine(routine, text, fetcher) : null;
    if (message.kind === "feedback" && bot)
      return (text: string) => postFeedback(bot, db, message.feedbackId, text, fetcher);
    const slack = opsSlack(env, noticeKind(message));
    return slack ? (text: string) => postToWebhook(slack, text, fetcher) : null;
  };
  const dashboard = dashboardUrl(env);
  let loaded: Promise<Exclusions> | undefined;
  const exclusions = () =>
    (loaded ??= loadExclusions(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS)));
  const sent = schema.operatorPingSent;
  for (const message of batch.messages) {
    if (message.body.kind === "event_delivery") {
      const outcome = await deliverWebhookEvents(
        env,
        db,
        message.body.subscriptionId,
        message.attempts,
        fetcher,
        now,
      ).catch((error: unknown) => {
        log.error("operator.event_webhook_failed", "event webhook delivery failed", { error });
        return "retry" as const;
      });
      if (outcome === "retry") message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      else message.ack();
      continue;
    }
    const send = deliver(message.body);
    if (!send) {
      if (message.body.kind === "install_group")
        await dropInstallPing(db, message.body.key).catch(() => {});
      message.ack();
      continue;
    }
    const key = pingKey(message.body);
    let claimed = false;
    try {
      if (message.body.kind === "install_group") {
        const ours = async () => (await exclusions()).ours;
        await postInstallGroup(db, message.body.key, send, ours, dashboard, now);
        message.ack();
        continue;
      }
      if (key) {
        const [done] = await db
          .select({ key: sent.key })
          .from(sent)
          .where(eq(sent.key, key))
          .limit(1);
        if (done) {
          message.ack();
          continue;
        }
      }
      const text = await renderOperatorPing(db, message.body, now, exclusions, dashboard);
      if (text === null) {
        message.ack();
        continue;
      }
      if (key) {
        const [claim] = await db
          .insert(sent)
          .values({ key, sentAt: new Date(now) })
          .onConflictDoNothing()
          .returning({ key: sent.key });
        if (!claim) {
          message.ack();
          continue;
        }
        claimed = true;
      }
      await send(text);
      message.ack();
    } catch (error) {
      if (claimed && key)
        await db
          .delete(sent)
          .where(eq(sent.key, key))
          .catch(() => {});
      log.error("operator.ping_not_sent", "operator ping not sent", {
        kind: message.body.kind,
        attempts: message.attempts,
        error,
      });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

// Skip reasons that point at a provider's outage or at GitHub, not at the workspace's own setup or
// limits. Free minutes used up, spend caps, steps turned off, no idle machine and the like are the
// workspace's to fix: they reach its admins (src/alerts/routing-issues.ts), and operators hear once.
const OUR_SKIPS = new Set<string>(["provider_unhealthy", "github_rate_limited"]);
// Picks that stopped before the runner order for a reason we don't recognise, or because the job
// couldn't be read: worth a look. A suspended App, missing repo access or a runner group is theirs.
const OUR_SETUP = new Set<string>(["unreadable_job", "other"]);

type Walk = { skipped?: { key: string; reason: string }[] } | null;

/**
 * The reasons a failed relay is worth an operator's look, such as `blacksmith:provider_unhealthy`,
 * or none when the workspace's own setup or limits explain it.
 */
export function operatorReasons(data: Record<string, unknown>): string[] {
  const walk = (data.walk ?? null) as Walk;
  if (!walk) {
    const reason = setupReason(typeof data.reason === "string" ? data.reason : "");
    return OUR_SETUP.has(reason) ? [`setup:${reason}`] : [];
  }
  const reasons = (walk.skipped ?? [])
    .filter((step) => OUR_SKIPS.has(step.reason))
    .map((step) => `${step.key}:${step.reason}`);
  return [...new Set(reasons)].sort();
}

/** A cron ping, with the operator_ping_sent key that keeps it from repeating. */
export type WindowPing = { key: string; text: string };

/**
 * The cron's pings for what happened in [since, until), oldest first: runs that couldn't be routed.
 * Each is keyed (operator_ping_sent) so it isn't told every 15 minutes: a reason that may be ours
 * (operatorReasons) once a day per workspace, the workspace's own limits or setup once a month per
 * workspace and lead reason. `ignoredGithubIds` are test accounts to leave out, like our own.
 */
export async function collectOperatorPings(
  db: Db,
  since: Date,
  until: Date,
  ignoredGithubIds: number[] = [],
  dashboard?: string,
): Promise<WindowPing[]> {
  const named = (row: { workspaceId: string; workspace: string }) =>
    workspaceLink({ id: row.workspaceId, name: row.workspace }, dashboard);
  const { ours } = await loadExclusions(db, ignoredGithubIds);
  const pings: (WindowPing & { at: number })[] = [];
  const events = schema.activityEvent;
  const inWindow = and(gte(events.occurredAt, since), lt(events.occurredAt, until));
  const day = until.toISOString().slice(0, 10);

  const unroutable = await db
    .select({
      workspaceId: events.workspaceId,
      workspace: schema.workspace.name,
      data: events.data,
      occurredAt: events.occurredAt,
    })
    .from(events)
    .innerJoin(schema.workspace, eq(schema.workspace.id, events.workspaceId))
    .where(and(eq(events.type, "job.unroutable"), inWindow))
    .orderBy(desc(events.id));
  const theirs = unroutable
    .filter((row) => !ours.has(row.workspaceId))
    .map((row) => ({ ...row, reasons: operatorReasons(row.data) }));
  const runLink = (data: Record<string, unknown>) => {
    const repository = typeof data.repository === "string" ? data.repository : null;
    const runId = typeof data.runId === "number" ? data.runId : null;
    return (
      repository &&
      (runId ? githubLink(`${repository}/actions/runs/${runId}`, repository) : esc(repository))
    );
  };

  // Failures that may be ours: every window's count, once a day per workspace and reasons.
  const maybeOurs = theirs.filter((row) => row.reasons.length > 0);
  for (const [workspaceId, rows] of Map.groupBy(maybeOurs, (row) => row.workspaceId)) {
    const latest = rows[0]!;
    const reasons = [...new Set(rows.flatMap((row) => row.reasons))].sort();
    const reason = typeof latest.data.reason === "string" ? latest.data.reason : null;
    const runs = rows.length === 1 ? "1 run" : `${rows.length} runs`;
    const where = runLink(latest.data);
    const detail = [where && `in ${where}`, reason && `"${esc(reason)}"`]
      .filter(Boolean)
      .join(": ");
    pings.push({
      at: latest.occurredAt.getTime(),
      key: `unroutable:${workspaceId}:${day}:${reasons.join(",")}`,
      text: `:warning: ${named(latest)}: ${runs} couldn't be routed in the last 15 minutes${detail ? `. Latest ${detail}` : ""}`,
    });
  }

  // The workspace's own limits or setup: one heads-up the first time each lead reason (such as
  // Blacksmith's free minutes) stops its jobs in a calendar month, the cycle most limits reset on.
  const theirOwn = theirs.flatMap((row) => {
    if (row.reasons.length > 0) return [];
    const lead = leadReason(row.data);
    return lead ? [{ ...row, lead: `${lead.provider ?? lead.kind}:${lead.reason}` }] : [];
  });
  const month = day.slice(0, 7);
  for (const rows of Map.groupBy(theirOwn, (row) => `${row.workspaceId}:${row.lead}`).values()) {
    const first = rows.at(-1)!;
    const reason = typeof first.data.reason === "string" ? noRunnerLead(first.data.reason) : null;
    const where = runLink(first.data);
    pings.push({
      at: first.occurredAt.getTime(),
      key: `unroutable:${first.workspaceId}:${month}:${first.lead}`,
      text: `:information_source: ${named(first)}: jobs stopped routing${where ? ` in ${where}` : ""}${reason ? `: "${esc(reason)}"` : ""}. No more pings for this reason this month`,
    });
  }

  return pings.sort((a, b) => a.at - b.at).map(({ key, text }) => ({ key, text }));
}

/**
 * The installation an `installation.deleted` webhook is about to forget, or null when it stays
 * quiet: our own and test workspaces, and a workspace that's already gone (an operator delete).
 * The Slack ping (install-pings.ts) and the PostHog event (product-events.ts) both use it.
 */
export async function readUninstall(
  env: Env,
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<Uninstall | null> {
  const [install] = await db
    .select({
      id: schema.workspace.id,
      createdAt: schema.workspace.createdAt,
      login: schema.githubInstallation.accountLogin,
      type: schema.githubInstallation.accountType,
    })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspace.installationId, installationId))
    .limit(1);
  if (!install) return null;
  const { ours } = await loadExclusions(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS));
  if (ours.has(install.id)) return null;
  return {
    workspaceId: install.id,
    login: install.login,
    accountType: accountTypeOf(install.type),
    days: Math.floor((now - install.createdAt.getTime()) / DAY_MS),
  };
}

/**
 * The cron's entry: posts the pings for the 15 minutes before `at` that weren't already told today
 * (operator_ping_sent). Does nothing without OPERATOR_SLACK_WEBHOOK_URL. A failed post is logged,
 * gives its claim back so the next window can try again, and the rest still go out.
 */
export async function sendOperatorPings(
  env: Env,
  at = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const url = opsSlack(env, "unroutable");
  if (!url) return 0;
  const until = new Date(at.getTime());
  const since = new Date(until.getTime() - PING_WINDOW_MS);
  const db = createDb(env.DB);
  const pings = await collectOperatorPings(
    db,
    since,
    until,
    parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
    dashboardUrl(env),
  );
  const sentTable = schema.operatorPingSent;
  let sent = 0;
  for (const { key, text } of pings) {
    let claimed = false;
    try {
      const [claim] = await db
        .insert(sentTable)
        .values({ key, sentAt: at })
        .onConflictDoNothing()
        .returning({ key: sentTable.key });
      if (!claim) continue;
      claimed = true;
      await postToWebhook(url, text, fetcher);
      sent += 1;
    } catch (error) {
      if (claimed)
        await db
          .delete(sentTable)
          .where(eq(sentTable.key, key))
          .catch(() => {});
      log.error("operator.ping_not_sent", "operator ping not sent", { error });
    }
  }
  return sent;
}
