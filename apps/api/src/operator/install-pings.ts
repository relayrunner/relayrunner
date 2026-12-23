/**
 * The "App installed" and "App uninstalled" pings. Each one is held for a couple of minutes
 * (install-ping-queue.ts), then posted together with the others of its kind made by the same person
 * or in the same GitHub enterprise, so an enterprise removing the App from four orgs is one message.
 *
 * Every held ping has a queue message that arrives when its hold is over. The newest ping of a
 * group posts them all; an older one's message leaves the group to it, unless the group has been
 * filling for MAX_HOLD_MS.
 */
import { eq, inArray, lt, sql } from "drizzle-orm";
import { createReplicaDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { addHistogram, type Histogram, histogramPercentile } from "../ingest/job-histogram.ts";
import { HOURLY, jobRollupRows } from "../ingest/job-rollup.ts";
import { selectRows } from "../ingest/job-rollup-rows.ts";
import { log } from "../log.ts";
import { DAY_MS } from "../time.ts";
import {
  accountTypeOf,
  type HeldPing,
  type InstallActor,
  type InstallPing,
  queueInstallPing,
  type RecentUsage,
  type Uninstall,
} from "./install-ping-queue.ts";
import {
  adminWorkspaceUrl,
  compactCount,
  esc,
  githubLink,
  listed as listNames,
  opsSlack,
  slackLink,
} from "./notify.ts";
import { enqueueOperatorPing, FIRST_FRESH_MS } from "./ping-queue.ts";

/** How long a group waits for more before it's posted anyway. */
export const MAX_HOLD_MS = 10 * 60 * 1000;
/** Accounts a message names before "and N more". */
const ACCOUNTS_SHOWN = 15;
const USAGE_DAYS = 7;
/** Fewer jobs than this say little about the slowest 5%. */
const MIN_WAITED_JOBS = 20;
/** The most of a workspace's jobs to read past what its rollup has built. */
const MAX_UNBUILT_MS = 2 * DAY_MS;

// A list for `in`, as one JSON parameter: D1 allows 100 per statement.
const valuesOf = (list: string[]) => sql`(select value from json_each(${JSON.stringify(list)}))`;

type InstallHeld = Extract<InstallPing, { kind: "install" }>;
type UninstallHeld = Extract<InstallPing, { kind: "uninstall" }>;
type Account = { login: string; accountType: Uninstall["accountType"] };

/**
 * A workspace's last week, for its uninstall ping. Built hours come from its own rows of
 * job_rollup_hour, by primary key, and only the hours since from its jobs, since scanning a week of
 * them could hold up D1. Null when the rollup is too far behind for that (a new install still
 * backfilling, or a suspended one).
 */
export async function recentUsage(
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<RecentUsage | null> {
  const state = schema.jobRollupState;
  const [built] = await db
    .select({ through: state.builtThrough })
    .from(state)
    .where(eq(state.installationId, installationId))
    .limit(1);
  const through = built?.through.getTime() ?? 0;
  if (through < now - MAX_UNBUILT_MS) return null;
  const rows = [
    ...(await selectRows(db, HOURLY, installationId, now - USAGE_DAYS * DAY_MS, through)),
    ...(await jobRollupRows(db, installationId, through, now)),
  ].filter((row) => row.step !== ""); // '' is a job no relay routed.
  const waits: Histogram = {};
  let routedJobs = 0;
  for (const row of rows) {
    routedJobs += row.jobs;
    addHistogram(waits, row.waitHist);
  }
  const waited = Object.values(waits).reduce((sum, jobs) => sum + jobs, 0);
  return {
    routedJobs,
    slowWaitMs: waited >= MIN_WAITED_JOBS ? histogramPercentile(waits, 0.95) : null,
  };
}

/**
 * Holds "App uninstalled" before the installation is forgotten, with its last week's usage, since
 * nothing of it is left to read afterwards. Never throws, so the uninstall still goes through.
 */
export async function pingUninstall(
  env: Env,
  db: Db,
  installationId: number,
  uninstall: Uninstall,
  actor: InstallActor,
) {
  if (!opsSlack(env, "milestone")) return;
  const usage = await recentUsage(createReplicaDb(env.DB), installationId).catch((error) => {
    log.warn("operator.uninstall_usage_not_read", "uninstall's usage not read", { error });
    return null;
  });
  const ping: UninstallHeld = { kind: "uninstall", ...uninstall, usage, ...actor };
  if (!(await queueInstallPing(db, ping)))
    await enqueueOperatorPing({ kind: "text", text: uninstallText([ping]) });
}

/** The held pings related to `key`'s, itself included, oldest first: same kind, and linked by a shared sender or enterprise. */
function relatedPings(held: HeldPing[], key: string): HeldPing[] {
  const start = held.find((row) => row.key === key);
  if (!start) return [];
  const related = new Set([start]);
  // A Set visits rows added while it's walked, so this follows links from link to link.
  for (const { data } of related)
    for (const row of held)
      if (
        row.data.kind === data.kind &&
        ((data.sender && row.data.sender?.id === data.sender.id) ||
          (data.enterprise && row.data.enterprise?.id === data.enterprise.id))
      )
        related.add(row);
  return [...related].sort((a, b) => a.at.getTime() - b.at.getTime() || (a.key < b.key ? -1 : 1));
}

/**
 * Posts the group `key`'s ping is in, or leaves it to a newer member. As with every ping, a claim in
 * operator_ping_sent keeps two messages from posting the same one. A failed post gives the claims
 * back and throws, for the queue to retry; the held rows go only once it's posted.
 */
export async function postInstallGroup(
  db: Db,
  key: string,
  send: (text: string) => Promise<unknown>,
  ours: () => Promise<Set<string>>,
  dashboard?: string,
  now = Date.now(),
) {
  const table = schema.operatorInstallPing;
  const sent = schema.operatorPingSent;
  // Any held for over a day was posted already, or lost its queue message.
  const stale = new Date(now - DAY_MS);
  const held = await db
    .select({ key: table.key, at: table.at, data: table.data, claimed: sent.key })
    .from(table)
    .leftJoin(sent, eq(sent.key, table.key));
  if (held.some((row) => row.at < stale)) await db.delete(table).where(lt(table.at, stale));
  const group = relatedPings(
    held.filter((row) => row.at >= stale && row.claimed === null),
    key,
  );
  if (!group.length) return;
  if (group.at(-1)!.key !== key && now - group[0]!.at.getTime() < MAX_HOLD_MS) return;

  const claims = await db.all<{ key: string }>(
    sql`insert or ignore into ${sent} (key, sent_at) select value, ${now} from json_each(${JSON.stringify(group.map((row) => row.key))}) returning key`,
  );
  const claimed = claims.map((row) => row.key);
  if (!claimed.length) return;
  try {
    const pings = group.filter((row) => claimed.includes(row.key)).map((row) => row.data);
    const text = await groupText(db, pings, ours, dashboard, now);
    if (text) await send(text);
  } catch (error) {
    await db
      .delete(sent)
      .where(inArray(sent.key, valuesOf(claimed)))
      .catch((error: unknown) =>
        log.error("operator.ping_not_sent", "operator ping's claim not given back", { error }),
      );
    throw error;
  }
  // One left behind is claimed, so it can't post again, and goes once it's stale.
  await db
    .delete(table)
    .where(inArray(table.key, valuesOf(claimed)))
    .catch(() => {});
}

/**
 * The Slack text for installs or uninstalls (all of one kind), or null when there's nothing to say:
 * an install whose workspace is gone, old, or one of `ours`. readUninstall already left out ours.
 */
export async function groupText(
  db: Db,
  pings: InstallPing[],
  ours: () => Promise<Set<string>>,
  dashboard?: string,
  now = Date.now(),
): Promise<string | null> {
  const uninstalls = pings.filter((ping) => ping.kind === "uninstall");
  if (uninstalls.length) return uninstallText(uninstalls);
  const installs = pings.filter((ping) => ping.kind === "install");
  return installs.length ? installText(db, installs, ours, dashboard, now) : null;
}

async function installText(
  db: Db,
  pings: InstallHeld[],
  ours: () => Promise<Set<string>>,
  dashboard: string | undefined,
  now: number,
) {
  const rows = await db
    .select({
      id: schema.workspace.id,
      createdAt: schema.workspace.createdAt,
      login: schema.githubInstallation.accountLogin,
      type: schema.githubInstallation.accountType,
      selection: schema.githubInstallation.repositorySelection,
    })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(inArray(schema.workspace.id, valuesOf(pings.map((ping) => ping.workspaceId))))
    .orderBy(schema.workspace.createdAt, schema.workspace.id);
  const recent = rows.filter((row) => row.createdAt.getTime() >= now - FIRST_FRESH_MS);
  if (!recent.length) return null;
  const left = await ours();
  const installs = recent
    .filter((row) => !left.has(row.id))
    .map((row) => ({
      ...row,
      ...pings.find((ping) => ping.workspaceId === row.id)!,
      accountType: accountTypeOf(row.type),
    }));
  if (!installs.length) return null;
  const shared = sharedActor(installs);
  const who = actorText(shared, installs);
  const about = (install: (typeof installs)[number]) => {
    const repos = install.selection === "all" ? "all repos" : "selected repos";
    const admin = dashboard
      ? `, ${slackLink(adminWorkspaceUrl(dashboard, install.id), "admin page")}`
      : "";
    const own = ownActor(install, shared).map((part) => `, ${part}`);
    return `${accountLink(install)} (${repos}${admin}${own.join("")})`;
  };
  if (installs.length === 1)
    return `:electric_plug: App installed on the ${accountKind(installs[0]!)} ${about(installs[0]!)}${who}`;
  return `:electric_plug: App installed on *${countAccounts(installs)}*${who}: ${listed(installs.map(about))}`;
}

function uninstallText(pings: UninstallHeld[]) {
  const shared = sharedActor(pings);
  const who = actorText(shared, pings);
  const days = pings.map((ping) => ping.days);
  const [least, most] = [Math.min(...days), Math.max(...days)];
  const when =
    most === 0
      ? "on the day it was installed"
      : `after ${least === most ? least : `${least} to ${most}`} ${most === 1 ? "day" : "days"}`;
  const usage = usageText(pings);
  const about = (ping: UninstallHeld) => {
    const own = ownActor(ping, shared);
    return accountLink(ping) + (own.length ? ` (${own.join(", ")})` : "");
  };
  if (pings.length === 1)
    return `:wastebasket: App uninstalled from the ${accountKind(pings[0]!)} ${accountLink(pings[0]!)} ${when}${who}${usage}`;
  return `:wastebasket: App uninstalled from *${countAccounts(pings)}* ${when}${who}: ${listed(pings.map(about))}${usage}`;
}

/** A second line with the last week's jobs, and the account whose jobs waited longest. */
function usageText(pings: UninstallHeld[]) {
  const known = pings.flatMap(({ login, usage }) => (usage ? [{ login, ...usage }] : []));
  if (!known.length) return "";
  const lead = `\n> Last ${USAGE_DAYS} days${known.length < pings.length ? ` in ${known.length} of the ${pings.length}` : ""}:`;
  const jobs = known.reduce((sum, usage) => sum + usage.routedJobs, 0);
  if (!jobs) return `${lead} no routed jobs`;
  const slowest = known
    .filter((usage) => usage.slowWaitMs !== null)
    .sort((a, b) => b.slowWaitMs! - a.slowWaitMs!)[0];
  const wait = slowest
    ? `. The slowest 5%${pings.length > 1 ? ` in ${esc(slowest.login)}` : ""} waited about ${durationText(slowest.slowWaitMs!)} or longer to start`
    : "";
  return `${lead} ${compactCount(jobs)} routed ${jobs === 1 ? "job" : "jobs"}${wait}`;
}

function durationText(ms: number) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds} sec` : `${Math.round(seconds / 60)} min`;
}

/**
 * The person and enterprise every ping has in common. A group can be linked by only one of them, and
 * then the other is named beside each account it's true of (ownActor).
 */
function sharedActor(pings: InstallActor[]): InstallActor {
  const [{ sender, enterprise }] = pings as [InstallActor];
  return {
    sender: pings.every((ping) => ping.sender?.id === sender?.id) ? sender : null,
    enterprise: pings.every((ping) => ping.enterprise?.id === enterprise?.id) ? enterprise : null,
  };
}

const byText = ({ login }: { login: string }) => `by *${githubLink(login, login)}*`;
const enterpriseText = ({ name }: { name: string }) => `${esc(name)} enterprise`;

/** " by *octo* (Acme enterprise)", for what the pings share. */
function actorText({ sender, enterprise }: InstallActor, pings: { login: string }[]) {
  // Someone acting on their own account needs no "by".
  const self = pings.length === 1 && sender?.login === pings[0]!.login;
  return (
    (sender && !self ? ` ${byText(sender)}` : "") +
    (enterprise ? ` (${enterpriseText(enterprise)})` : "")
  );
}

/** The person and enterprise of one ping that its group doesn't share. */
const ownActor = ({ sender, enterprise }: InstallActor, shared: InstallActor) => [
  ...(sender && !shared.sender ? [byText(sender)] : []),
  ...(enterprise && !shared.enterprise ? [enterpriseText(enterprise)] : []),
];

const accountKind = ({ accountType }: Account) =>
  accountType === "organization" ? "org" : "personal account";
const accountLink = ({ login }: Account) => `*${githubLink(login, login)}*`;
const countAccounts = (accounts: Account[]) =>
  `${accounts.length} ${accounts.every((account) => account.accountType === "organization") ? "orgs" : "accounts"}`;

const listed = (names: string[]) => listNames(names, ACCOUNTS_SHOWN);
