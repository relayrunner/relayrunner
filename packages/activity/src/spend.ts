import { runningText } from "@relayrunner/runner-order";
import type {
  Backlog,
  MachineUnhealthy,
  ProviderAccess,
  ProviderHeld,
  ProviderRoom,
  RunningLimit,
  SpendUsage,
  StartLimit,
  UsageOver,
} from "./events.ts";

/** "$1,250": whole dollars, as spend limits are set. */
export const dollars = (usd: number) => `$${Math.round(usd).toLocaleString("en-US")}`;

/** "acme has spent $212 on Depot this month, past its $200 limit", for a spend_limit skip. */
export function spendText(provider: string, spend: SpendUsage | undefined): string {
  if (!spend) return `${provider} is past its spend limit`;
  const { account, spentUsd, limitUsd, once } = spend;
  if (once)
    return `${account} has spent ${dollars(spentUsd)} on ${provider}, reaching its ${dollars(limitUsd)} one-time limit`;
  return `${account} has spent ${dollars(spentUsd)} on ${provider} this month, past its ${dollars(limitUsd)} limit`;
}

const PER_WINDOW = { minute: "a minute", hour: "an hour", day: "a day" } as const;

/** "60 an hour": a plan's start limit for a window. */
export const startsPerWindow = ({ window, limit }: StartLimit) =>
  limit === null ? `its ${window} limit` : `${limit.toLocaleString("en-US")} ${PER_WINDOW[window]}`;

/** "Boat has used all the job starts its plan allows (60 an hour)", for a start_limit skip. */
export function startLimitText(provider: string, starts: StartLimit | undefined): string {
  if (!starts) return `${provider} has used all the job starts its plan allows`;
  return `${provider} has used all the job starts its plan allows (${startsPerWindow(starts)})`;
}

const HELD = {
  account_held: "is holding this account's jobs",
  account_suspended: "has suspended this account",
  spend_cap: "is at the spend cap set in its dashboard",
  out_of_credit: "is out of free minutes and credit",
  no_credit: "is out of credit",
  paused: "is paused in its dashboard",
  app_suspended: "has its GitHub App suspended on this account",
  size_needs_plan: "needs a higher plan for a runner this big",
} as const;

/** "Groundbox is at the spend cap set in its dashboard", for a provider_held skip. */
export function heldText(provider: string, held: ProviderHeld | undefined): string {
  return held ? `${provider} ${HELD[held.reason]}` : `${provider} would hold the job`;
}

/**
 * "Groundbox's GitHub App isn't installed on this account", "Groundbox didn't start this repo's
 * last job within 10 minutes", or "Groundbox didn't pick up this repo's last job, so its GitHub App
 * may not have access to the repo", for a provider_no_access skip.
 */
export function accessText(provider: string, access: ProviderAccess | undefined): string {
  if (access?.cause === "not_installed")
    return `${provider}'s GitHub App isn't installed on this account`;
  if (access?.cause === "slow")
    return `${provider} didn't start this repo's last job within 10 minutes`;
  return `${provider} didn't pick up this repo's last job, so its GitHub App may not have access to the repo`;
}

/** "12 jobs on Depot had waited over 10 minutes for a runner", for a backed_up skip. */
export function backedUpText(provider: string, backlog: Backlog | undefined): string {
  if (!backlog) return `jobs on ${provider} were waiting too long for a runner`;
  const { jobs, minutes } = backlog;
  return `${jobs} ${jobs === 1 ? "job" : "jobs"} on ${provider} had waited over ${minutes} ${minutes === 1 ? "minute" : "minutes"} for a runner`;
}

/**
 * "your jobs on Depot were using 30 of the 32 vCPU this step allows and this one needs 4", for a
 * running_limit skip. A limit of the provider's own reads "Beam's limit on your account is 30 vCPU at
 * once and 28 were in use".
 */
export function runningLimitText(provider: string, running: RunningLimit | undefined): string {
  if (!running) return `your jobs on ${provider} were already using all this step allows`;
  const { used, needs, limit, unit, plan } = running;
  if (plan) {
    const why =
      needs > limit
        ? `this job needs ${needs}`
        : `${used} ${unit === "jobs" && used === 1 ? "was" : "were"} in use`;
    return `${provider}'s limit on your account is ${runningText(limit, unit)} at once and ${why}`;
  }
  if (unit === "jobs")
    return `${provider} already had ${used} of the ${runningText(limit, unit)} this step allows`;
  const text = `your jobs on ${provider} were using ${used} of the ${runningText(limit, unit)} this step allows`;
  return used >= limit ? text : `${text} and this one needs ${needs}`;
}

/** "$0.75", and never more than there is of `free` credit. */
const cents = (usd: number, round: "ceil" | "floor") =>
  `$${(Math[round](Math.round(usd * 1e6) / 1e4) / 100).toFixed(2)}`;

/**
 * "bead sets aside $0.75 of credit to start this job and your account had $0.30 free", or "bead had
 * no machine of this size free", for a provider_full skip.
 */
export function providerFullText(provider: string, room: ProviderRoom | undefined): string {
  if (room?.cause !== "credit") return `${provider} had no machine of this size free`;
  return `${provider} sets aside ${cents(room.needsUsd, "ceil")} of credit to start this job and your account had ${cents(room.freeUsd, "floor")} free`;
}

/**
 * "this workspace passed its limit of 10,000 relays a day, so only a GitHub-hosted step in its
 * runner order takes jobs until midnight UTC", for a usage_limit skip.
 */
export function usageLimitText(usage: UsageOver | undefined): string {
  if (!usage)
    return "this workspace passed its relay limit, so only a GitHub-hosted step in its runner order takes jobs for now";
  return `this workspace passed its limit of ${relaysPerWindow(usage)}, so only a GitHub-hosted step in its runner order takes jobs until ${usage.window === "day" ? "midnight UTC" : "the next minute"}`;
}

/** "10,000 relays a day": a workspace's relay limit. */
export const relaysPerWindow = ({ window, limit }: UsageOver) =>
  `${limit.toLocaleString("en-US")} relays ${PER_WINDOW[window]}`;

/** "Depot is turned off in the runner order", for a turned_off skip. */
export const turnedOffText = (provider: string) => `${provider} is turned off in the runner order`;

const DISK_FULL = "its disk is full";

/** "its disk is full" or "its last 3 jobs failed in setup", for one machine_unhealthy machine. */
export const unhealthyCauseText = ({
  cause,
  failures,
}: Pick<MachineUnhealthy, "cause" | "failures">) =>
  cause === "disk_full" ? DISK_FULL : `its last ${failures} jobs failed in setup`;

/** The cause and failures unhealthyCauseText put in words, which a health issue keeps. */
export const parseUnhealthyCause = (text: string): Pick<MachineUnhealthy, "cause" | "failures"> =>
  text === DISK_FULL
    ? { cause: "disk_full", failures: 1 }
    : { cause: "setup_failed", failures: Number(/\d+/.exec(text)?.[0] ?? 0) };

/**
 * "mac-mini is skipped because its disk is full", or "every machine that fits keeps failing jobs
 * in setup (a, b)", for a machine_unhealthy skip. `short` leaves out why and the names.
 */
export function unhealthyMachinesText(machines: MachineUnhealthy[], short = false): string {
  const [only] = machines;
  if (machines.length === 1 && only)
    return short
      ? `${only.machine} skipped`
      : `${only.machine} is skipped because ${unhealthyCauseText(only)}`;
  if (short || machines.length === 0) return "machines keep failing jobs in setup";
  const names = machines.map((m) => m.machine).join(", ");
  return `every machine that fits keeps failing jobs in setup (${names})`;
}
