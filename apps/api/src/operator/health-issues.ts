/**
 * Tells operators when something keeps failing in the background, which logs alone don't: a cron
 * task that fails run after run, an installation's queued task that fails on every try, or a
 * workspace integration that broke (src/operator/integration-issues.ts). Each failure is counted on a
 * health_issue row and the next success clears it. The 15-minute cron tells
 * operators (notify.ts: the ops Slack and the operator inbox) when an issue passes its kind's
 * threshold, reminds twice over the next week (REMINDER_GAPS_MS) while it stays open, then goes
 * quiet until it clears and breaks again. A workspace's owners and admins get the same schedule
 * for its integrations (src/operator/integration-issues.ts) and machines (src/operator/machine-issues.ts).
 */
import type { WorkspaceProblem } from "@relayrunner/email";
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { type Db, createDb, schema } from "../db/index.ts";
import { valuesOf } from "../db/values.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { providerName } from "@relayrunner/providers";
import { dashboardUrl } from "../email.ts";
import { type AlertSubject, alertSubjects } from "./alert-subjects.ts";
import { adminWorkspaceUrl, esc, notifyOperators, workspaceLink } from "./notify.ts";
import { hasUnroutableSurge } from "../alerts/unroutable-surge.ts";
import { DAY_MS } from "../time.ts";
import { log, withLogContext } from "../log.ts";

/**
 * How long a skipped machine has to go without failing before its problem counts as fixed. Three
 * days, so a machine that sits idle over a weekend doesn't look fixed on Monday.
 */
export const MACHINE_FIXED_AFTER_MS = 3 * DAY_MS;

/**
 * Failures in a row before anyone hears: three runs of a cron task; both tries of a queued task in
 * two cron runs in a row, so a few minutes of D1 refusing queries stay quiet; relays left unclaimed
 * in two sweeps in a row; and a workspace integration at once.
 */
export const HEALTH_ISSUE_KINDS = {
  cron: { threshold: 3 },
  task: { threshold: 4 },
  // A workspace's own integration, whose owners and admins are emailed too (integration-issues.ts).
  integration: { threshold: 1, ownersEmailed: true },
  // Relay jobs nobody claimed for over 5 minutes, in two 15-minute sweeps in a row
  // (src/routing/pick-sweep.ts), so relays a deploy cut off and the next sweep rescued stay quiet.
  relays: { threshold: 2 },
  // A queued task that runs only once, such as a weekly digest, used up its tries
  // (src/github/installation-tasks.ts): nothing will run it again, so at once.
  lost: { threshold: 1 },
  // Most of a provider's connections fail to sync the same way (src/operator/provider-sync-issues.ts),
  // checked hourly.
  "provider-sync": { threshold: 3 },
  // A self-hosted machine the Router skips for failing jobs in setup (src/operator/machine-issues.ts):
  // opened when it trips, which already takes a full disk or a few failures in a row. A nearly full
  // disk fails some jobs and passes others, so it clears and trips again many times a day. That's
  // one problem until it stays clear for `fixedAfterMs`: its alerts keep one schedule, and
  // `failures` counts the times it tripped since `firstFailedAt`.
  machine: { threshold: 1, ownersEmailed: true, fixedAfterMs: MACHINE_FIXED_AFTER_MS },
  // A workspace's own problems, told only to its owners and admins (src/alerts): a shared runner
  // offline, low on disk, or gone from GitHub in two 15-minute sweeps in a row, and jobs that
  // couldn't route piling up in the last hour. One that comes back within a week of its last
  // alert picks up that alert's schedule instead of starting over, so a runner that drops every
  // night doesn't email every night.
  offline: { threshold: 2, workspace: true },
  "low-disk": { threshold: 2, workspace: true },
  removed: { threshold: 2, workspace: true },
  unroutable: { threshold: 1, workspace: true },
  // Routed jobs waiting a long time for a runner (src/alerts/long-waits.ts). Nobody hears until
  // GitHub confirms they're still queued, so at once.
  "long-waits": { threshold: 1, workspace: true },
  // A hosted provider's runner type stopped starting the workspace's jobs
  // (src/alerts/provider-stalls.ts), which already takes 3 jobs in a row, so at once.
  "provider-stalled": { threshold: 1, workspace: true },
  // The workspace passed its relay limit today (src/routing/usage-limits.ts), at once.
  "usage-limit": { threshold: 1, workspace: true },
} satisfies Record<
  string,
  { threshold: number; workspace?: true; ownersEmailed?: true; fixedAfterMs?: number }
>;

/** How long after its last alert a workspace problem that comes back continues that schedule. */
const COMEBACK_MS = 7 * DAY_MS;

const UNROUTABLE_PREFIX = "unroutable:";

/** The key of a workspace's `unroutable` issue. */
export const unroutableKey = (workspaceId: string) => UNROUTABLE_PREFIX + workspaceId;

/** The workspace an `unroutable` issue's key names. */
export const unroutableWorkspace = (key: string) => key.slice(UNROUTABLE_PREFIX.length);

const isWorkspaceKind = (kind: HealthIssueKind) =>
  (HEALTH_ISSUE_KINDS[kind] as { workspace?: true }).workspace === true;

/**
 * How long an issue of this kind stays clear before it counts as fixed, for kinds that wait. Only
 * for a kind recorded when it starts failing, not on every failure, since `failures` then counts
 * how often it came back.
 */
const fixedAfter = (kind: HealthIssueKind) =>
  (HEALTH_ISSUE_KINDS[kind] as { fixedAfterMs?: number }).fixedAfterMs;

/**
 * After the first alert, reminders go out 2 days later and 4 days after that (about a week in all),
 * then nothing more for this run of failures. Something left broken, like an App a workspace
 * paused for good, doesn't keep emailing anyone.
 */
export const REMINDER_GAPS_MS = [2 * DAY_MS, 4 * DAY_MS];

export type HealthIssueKind = keyof typeof HEALTH_ISSUE_KINDS;

type Rules = typeof HEALTH_ISSUE_KINDS;

/** The kinds a workspace's owners and admins hear about. */
export type OwnerIssueKind = {
  [K in HealthIssueKind]: Rules[K] extends { workspace: true } | { ownersEmailed: true }
    ? K
    : never;
}[HealthIssueKind];

/** One run of something that can fail: `error` is set when it failed. */
export type Outcome = { key: string; kind: HealthIssueKind; error?: unknown };

const issue = schema.healthIssue;
const ERROR_LENGTH = 500;

/**
 * Records several outcomes in one round trip: failures count toward their issue (opening it on the
 * first), and successes clear theirs. Never throws, since it runs beside the work it records.
 */
export async function recordOutcomes(db: Db, outcomes: Outcome[], now = new Date()) {
  const succeeded = outcomes.filter((outcome) => outcome.error === undefined);
  const statements = [
    ...outcomes
      .filter((outcome) => outcome.error !== undefined)
      .map((outcome) => failureUpsert(db, outcome, now)),
    ...(succeeded.length
      ? [
          db
            .update(issue)
            .set({ clearedAt: now })
            .where(
              and(
                inArray(issue.key, valuesOf(succeeded.map((outcome) => outcome.key))),
                isNull(issue.clearedAt),
              ),
            ),
        ]
      : []),
  ];
  await inOneBatch(db, statements).catch((error) =>
    log.error("operator.health_issues_not_recorded", "health issues not recorded", { error }),
  );
}

/**
 * Records a sweep that checks every issue of `kinds` at once. Failures open or count toward their
 * issue; open issues that came back fine, or that the sweep no longer checks (not in `checked`),
 * clear. Writes that change nothing are left out: a success with no open issue, and a failure
 * already past its threshold with the same error.
 */
export async function recordSweep(
  db: Db,
  kinds: HealthIssueKind[],
  outcomes: Outcome[],
  checked: Set<string>,
  now = new Date(),
) {
  const open = new Map(
    (
      await db
        .select({ key: issue.key, kind: issue.kind, failures: issue.failures, error: issue.error })
        .from(issue)
        .where(and(inArray(issue.kind, kinds), isNull(issue.clearedAt)))
    ).map((row) => [row.key, row]),
  );
  const reported = new Set(outcomes.map((outcome) => outcome.key));
  const changes = outcomes.filter((outcome) => {
    const row = open.get(outcome.key);
    if (outcome.error === undefined) return Boolean(row);
    return !(
      row &&
      row.failures >= HEALTH_ISSUE_KINDS[outcome.kind].threshold &&
      row.error === errorMessage(outcome.error).slice(0, ERROR_LENGTH)
    );
  });
  const unchecked = [...open.values()]
    .filter((row) => !reported.has(row.key) && !checked.has(row.key))
    .map((row) => ({ key: row.key, kind: row.kind as HealthIssueKind }));
  await recordOutcomes(db, [...changes, ...unchecked], now);
}

// A failure after the issue cleared starts a new run of failures, or goes on with the last one when
// its kind waits to count as fixed (fixedAfterMs). A workspace problem told in the last week keeps
// its alerts, so its next one is a reminder on that schedule.
function failureUpsert(db: Db, outcome: Outcome, now: Date) {
  const error = errorMessage(outcome.error).slice(0, ERROR_LENGTH);
  const cleared = sql`${issue.clearedAt} is not null`;
  const wait = fixedAfter(outcome.kind);
  const newRun =
    wait === undefined
      ? cleared
      : sql`${cleared} and ${issue.clearedAt} <= ${now.getTime() - wait}`;
  const restart = isWorkspaceKind(outcome.kind)
    ? sql`${cleared} and (${issue.alertedAt} is null or ${issue.alertedAt} < ${now.getTime() - COMEBACK_MS})`
    : newRun;
  return db
    .insert(issue)
    .values({ key: outcome.key, kind: outcome.kind, error, failures: 1, firstFailedAt: now })
    .onConflictDoUpdate({
      target: issue.key,
      set: {
        error,
        failures: sql`case when ${newRun} then 1 else ${issue.failures} + 1 end`,
        firstFailedAt: sql`case when ${newRun} then ${now.getTime()} else ${issue.firstFailedAt} end`,
        alerts: sql`case when ${restart} then 0 else ${issue.alerts} end`,
        alertedAt: sql`case when ${restart} then null else ${issue.alertedAt} end`,
        clearedAt: null,
      },
    });
}

/**
 * Runs the cron's tasks side by side, records each one's outcome under `cron:<name>`, and throws
 * the first failure once all have finished.
 */
export async function runCronTasks(db: Db, tasks: Record<string, () => Promise<unknown>>) {
  const names = Object.keys(tasks);
  const results = await Promise.allSettled(names.map((name) => cronWork(name, tasks[name]!)));
  await recordOutcomes(
    db,
    results.map((result, index) => ({
      key: `cron:${names[index]}`,
      kind: "cron",
      ...(result.status === "rejected" && { error: result.reason ?? "failed" }),
    })),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** Runs one cron task with its name on its log lines, so a slow query says which task ran it. */
export const cronWork = <T>(name: string, run: () => Promise<T>) =>
  withLogContext({ work: `cron:${name}` }, async () => run());

/** Whether an alert comes after the first for its problem, and whether it's the last one. */
export type Reminder = boolean | "last";

/** What one message covering all of these is: "last" when every one is, or a reminder. */
export const sharedReminder = (alerts: { reminder: Reminder }[]): Reminder =>
  alerts.every(({ reminder }) => reminder === "last")
    ? "last"
    : alerts.every(({ reminder }) => Boolean(reminder));

export type HealthAlert = {
  key: string;
  kind: HealthIssueKind;
  state: "failing" | "cleared";
  /** A failing alert after the first one for this run of failures. */
  reminder: Reminder;
  failures: number;
  since: Date;
  /** When it was last told before this alert, or null for the first. */
  toldBefore?: Date | null;
  /** The last alert, when this one is sent before its reminder because many more jobs failed since. */
  surgeSince?: Date;
  /** When a cleared alert's issue cleared. */
  until?: Date;
  error: string;
};

/** A problem due to be told to a workspace's owners and admins (src/alerts/workspace-alerts.ts). */
export type WorkspaceAlert = {
  workspaceId: string;
  problem: WorkspaceProblem;
  reminder: Reminder;
  /** When its issue opened, the earliest when it covers several. */
  since: Date;
};

/**
 * The alerts due now, marked as sent: issues past their threshold that are due their first alert or
 * a reminder (or whose jobs piled up since the first, src/alerts/unroutable-surge.ts), and cleared issues that were told (which are then deleted). Cleared issues nobody
 * heard about are deleted quietly.
 */
export async function takeHealthAlerts(db: Db, now = new Date()): Promise<HealthAlert[]> {
  const rows = await db
    .select()
    .from(issue)
    .where(or(isNotNull(issue.clearedAt), lt(issue.alerts, REMINDER_GAPS_MS.length + 1)));
  const alerts: HealthAlert[] = [];
  const cleared: string[] = [];
  const told: string[] = [];
  for (const row of rows) {
    const kind = row.kind as HealthIssueKind;
    const rules = HEALTH_ISSUE_KINDS[kind];
    const alert = {
      key: row.key,
      kind,
      reminder: row.alerts >= REMINDER_GAPS_MS.length ? ("last" as const) : row.alerts > 0,
      failures: row.failures,
      since: row.firstFailedAt,
      error: row.error,
    };
    if (row.clearedAt) {
      // One that waits to count as fixed is kept until then, and nobody is told it cleared.
      const wait = rules && fixedAfter(kind);
      if (wait !== undefined) {
        if (now.getTime() - row.clearedAt.getTime() >= wait) cleared.push(row.key);
        continue;
      }
      // A workspace problem is kept for a week after its last alert, in case it comes back, and
      // nobody is told it cleared: the dashboard shows it's fine.
      if (isWorkspaceKind(kind)) {
        if (!row.alertedAt || now.getTime() - row.alertedAt.getTime() >= COMEBACK_MS)
          cleared.push(row.key);
        continue;
      }
      if (row.alertedAt) alerts.push({ ...alert, state: "cleared", until: row.clearedAt });
      cleared.push(row.key);
      continue;
    }
    if (!rules || row.failures < rules.threshold) continue;
    const isDue = due(row, now);
    const surgeSince = isDue ? undefined : await surgedSince(db, row);
    if (!isDue && !surgeSince) continue;
    alerts.push({
      ...alert,
      state: "failing",
      toldBefore: row.alertedAt,
      ...(surgeSince && { surgeSince }),
    });
    told.push(row.key);
  }
  await inOneBatch(db, [
    ...(cleared.length
      ? [
          db
            .delete(issue)
            .where(and(inArray(issue.key, valuesOf(cleared)), isNotNull(issue.clearedAt))),
        ]
      : []),
    ...(told.length
      ? [
          db
            .update(issue)
            .set({ alerts: sql`${issue.alerts} + 1`, alertedAt: now })
            .where(inArray(issue.key, valuesOf(told))),
        ]
      : []),
  ]);
  return alerts;
}

/**
 * Takes back alerts takeHealthAlerts marked as sent that nobody was sent after all, so the next
 * failure tells them instead of waiting for a reminder.
 */
export async function putBackAlerts(db: Db, alerts: Pick<HealthAlert, "key" | "toldBefore">[]) {
  await inOneBatch(
    db,
    alerts.map(({ key, toldBefore }) =>
      db
        .update(issue)
        .set({ alerts: sql`${issue.alerts} - 1`, alertedAt: toldBefore ?? null })
        .where(eq(issue.key, key)),
    ),
  );
}

/**
 * When an `unroutable` issue was first told, if far more jobs have failed since. If that can't be
 * read, the other alerts still go out and the next run asks again.
 */
async function surgedSince(
  db: Db,
  row: { key: string; kind: string; alerts: number; alertedAt: Date | null },
) {
  if (row.kind !== "unroutable" || row.alerts !== 1 || !row.alertedAt) return undefined;
  const surged = await hasUnroutableSurge(db, unroutableWorkspace(row.key), row.alertedAt).catch(
    (error: unknown) => {
      log.warn("operator.surge_not_read", "unroutable jobs not counted", { error });
      return false;
    },
  );
  return surged ? row.alertedAt : undefined;
}

// Whether an open issue is due its first alert or its next reminder.
function due(row: { alerts: number; alertedAt: Date | null }, now: Date) {
  if (!row.alertedAt || row.alerts === 0) return true;
  const gap = REMINDER_GAPS_MS[row.alerts - 1];
  return gap !== undefined && now.getTime() - row.alertedAt.getTime() >= gap;
}

// Drizzle's batch takes a non-empty tuple.
async function inOneBatch(db: Db, statements: Parameters<Db["batch"]>[0][number][]) {
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/**
 * One sentence per alert, for Slack and the operator email alike: what broke, for how long, and
 * what it holds up. `subject` names what broke and its workspace (alert-subjects.ts); without one,
 * the sentence names the issue's key.
 */
export function alertLine(
  alert: HealthAlert,
  subject: AlertSubject = { name: alert.key },
  now = new Date(),
) {
  const { name } = subject;
  const lasted = lastedFor(alert.since, alert.until ?? now);
  if (alert.state === "cleared")
    return alert.kind === "relays"
      ? `Relay jobs are being claimed again, after ${lasted} stuck.`
      : `${name} works again, after ${lasted} of failures.`;
  const reminder = alert.reminder ? "Still broken: " : "";
  const emailed = "Its owners and admins were emailed.";
  if (alert.kind === "relays")
    return `${reminder}Relay jobs have been stuck for ${lasted}: ${alert.error}. Their workflow runs can't start until a runner claims them. GitHub may not be handing out jobs, so check https://www.githubstatus.com first. If it shows no problem, look in the API Worker's logs. We keep trying every 15 minutes.`;
  if (alert.kind === "integration")
    return `${reminder}${subject.workspace ? "" : `${name}: `}${capitalize(alert.error)}. ${emailed}`;
  if (alert.kind === "machine") {
    const again =
      alert.failures > 1 ? ` Its jobs started failing ${alert.failures} times in ${lasted}.` : "";
    return `${reminder}${name} is skipped because ${alert.error}.${again} ${emailed}`;
  }
  if (alert.kind === "lost")
    return `${reminder}${name} ran out of tries and won't run again: ${alert.error}`;
  const failures = alert.failures === 1 ? "once" : `${alert.failures} times in a row`;
  return `${reminder}${name} failed ${failures} over ${lasted}: ${alert.error}`;
}

/** "12 minutes", "3 hours", "2 days": how long from `from` to `to`, rounded down, at least a minute. */
export function lastedFor(from: Date, to: Date) {
  const minutes = Math.max(1, Math.floor((to.getTime() - from.getTime()) / 60_000));
  const [count, unit] =
    minutes < 120
      ? [minutes, "minute"]
      : minutes < 48 * 60
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / (24 * 60)), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * An alert for Slack and for the operator email: led by its workspace's name, linked in Slack to
 * the workspace's admin page and followed by that page's address in the email.
 */
export function alertMessage(
  alert: HealthAlert,
  subject: AlertSubject | undefined,
  dashboard: string,
  now = new Date(),
) {
  const line = alertLine(alert, subject, now);
  const workspace = subject?.workspace;
  if (!workspace) return { slack: esc(line), text: line };
  return {
    slack: `${workspaceLink(workspace, dashboard)}: ${esc(line)}`,
    text: `${workspace.name}: ${line} ${adminWorkspaceUrl(dashboard, workspace.id)}`,
  };
}

/**
 * Who among operators hears about an alert. Email is for our own work failing (a cron, a queued
 * task), which an operator has to fix, for relays nobody claims, and for either working again, as a
 * reply in the same conversation. A problem whose owners and admins were emailed (ownersEmailed) is Slack
 * only, and nobody hears that it cleared. A workspace's own problems never reach operators.
 */
export function operatorAudience(alert: HealthAlert): { slack: boolean; email: boolean } {
  const rules = HEALTH_ISSUE_KINDS[alert.kind] as { workspace?: true; ownersEmailed?: true };
  if (rules.workspace) return { slack: false, email: false };
  const theirs = rules.ownersEmailed === true;
  if (alert.state === "cleared") return { slack: !theirs, email: !theirs };
  return { slack: true, email: !theirs };
}

/**
 * The 15-minute cron's entry: sends what's due to Slack and the operator inbox (operatorAudience),
 * and returns the alerts so integration ones can reach their workspaces too.
 */
export async function sendHealthAlerts(env: Env, now = new Date(), fetcher: typeof fetch = fetch) {
  const db = createDb(env.DB);
  const alerts = await takeHealthAlerts(db, now);
  const ours = alerts.filter((alert) => operatorAudience(alert).slack);
  if (!ours.length) return alerts;
  log.error("operator.health_alerts", "health alerts", { alerts: ours });
  const subjects = await alertSubjects(db, ours, providerName).catch((error: unknown) => {
    log.error("operator.alert_subjects_not_read", "alert subjects not read", { error });
    return new Map<string, AlertSubject>();
  });
  const dashboard = dashboardUrl(env);
  const messages = ours.map((alert) => {
    const subject = subjects.get(alert.key);
    const { slack, text } = alertMessage(alert, subject, dashboard, now);
    const line = {
      key: alert.key,
      name: subject?.name ?? alert.key,
      text,
      ...(alert.kind === "relays" && { stuckRelays: true as const }),
    };
    return { alert, slack, line, email: operatorAudience(alert).email };
  });
  const emailed = messages.filter((m) => m.email);
  const failing = emailed.filter((m) => m.alert.state === "failing").map((m) => m.line);
  await notifyOperators(
    env,
    {
      kind: "health-alert",
      slack: messages.map((message) => message.slack).join("\n"),
      emails: [
        ...(failing.length
          ? [{ template: "health-alert" as const, context: { lines: failing } }]
          : []),
        // One each, so each answers its own "keeps failing" conversation.
        ...emailed
          .filter((m) => m.alert.state === "cleared")
          .map((m) => ({ template: "health-alert" as const, context: { cleared: m.line } })),
      ],
    },
    fetcher,
  );
  return alerts;
}
