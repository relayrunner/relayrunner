// How a skipped step's machines and minutes read, shared by the Router's failure message (the API)
// and the Activity page's explanations (the dashboard).
import { RUNNER_LABELS, type RunnerKey, STALE_MINUTES_HOURS } from "@relayrunner/runner-order";
import { dollars } from "./spend.ts";
import type {
  FullMachine,
  GitHubBudget,
  MinutesUnknown,
  MinutesUsage,
  NotSharedMachine,
} from "./events.ts";

/** "a, b and c". */
const list = (names: string[]) => `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * "atticus-mbp only runs Atticus's jobs", or for several, "a and b only run their owners' jobs".
 * `short`, or more than three, counts them instead.
 */
export function notSharedText(machines: NotSharedMachine[], short = false): string {
  const [only] = machines;
  if (machines.length === 1 && only)
    return `${only.machine} only runs ${only.owner ? `${only.owner}'s` : "its owner's"} jobs`;
  if (machines.length === 0) return "no machine takes this job";
  if (short || machines.length > 3)
    return `${machines.length} machines only run their owners' jobs`;
  return `${list(machines.map((m) => m.machine))} only run their owners' jobs`;
}

/**
 * "atticus-mbp is full (2 of 2 running)", or for several, "every machine that fits is full (…)".
 * `short` counts them instead.
 */
export function fullText(machines: FullMachine[], short = false): string {
  const [only] = machines;
  if (machines.length === 1 && only)
    return `${only.machine} is full (${only.running} of ${only.slots} running)`;
  if (machines.length === 0) return "machines are full";
  if (short) return `${machines.length} machines are full`;
  const each = machines.map((m) => `${m.machine} ${m.running} of ${m.slots}`).join(", ");
  return `every machine that fits is full (${each} running)`;
}

const count = (n: number) => Math.round(n).toLocaleString("en-US");

/** 82, for 1,640 of 2,000 minutes. */
export const usedPercent = (minutes: Pick<MinutesUsage, "usedMinutes" | "quotaMinutes">) =>
  Math.floor((minutes.usedMinutes / minutes.quotaMinutes) * 100);

const minutesKind = (key: RunnerKey) =>
  key === "github" ? "included minutes" : `free ${RUNNER_LABELS[key]} minutes`;

/**
 * Why a strict minutes limit skipped its step: "relayrunner's included minutes aren't known yet,
 * so the strict limit skips GitHub-hosted until they are", or "… were last read over 6 hours ago,
 * so the strict limit skips Blacksmith until they're read again".
 */
export function minutesUnknownText(
  unknown: MinutesUnknown | undefined,
  key: RunnerKey = "github",
): string {
  const kind = minutesKind(key);
  const who = unknown?.account ? `${unknown.account}'s` : "this workspace's";
  return unknown?.readAt
    ? `${who} ${kind} were last read over ${STALE_MINUTES_HOURS} hours ago, so the strict limit skips ${RUNNER_LABELS[key]} until they're read again`
    : `${who} ${kind} aren't known yet, so the strict limit skips ${RUNNER_LABELS[key]} until they are`;
}

/** "acme has used its 2,000 included minutes, and its $0 GitHub budget stops more". */
export function githubBudgetText(budget: GitHubBudget | undefined): string {
  if (!budget)
    return "The account's included minutes are used up, and its GitHub budget stops more";
  const { account, quotaMinutes, budgetUsd } = budget;
  return `${account} has used its ${count(quotaMinutes)} included minutes, and its ${dollars(budgetUsd)} GitHub budget stops more`;
}

/** A minutes limit's size, before "limit": "80%", "1,500-minute". */
export const limitName = (percent: number, minutes?: number) =>
  minutes ? `${count(minutes)}-minute` : `${percent}%`;

/**
 * "relayrunner has used 1,640 of its 2,000 included minutes (82%), past the 80% limit", or for
 * another provider "relayrunner has used 2,450 of its 3,000 free Blacksmith minutes (82%), …".
 */
export function minutesText(
  reason: "minutes_limit" | "minutes_runway",
  minutes: MinutesUsage | undefined,
  key: RunnerKey = "github",
): string {
  if (!minutes) return `${RUNNER_LABELS[key]} is past its minutes limit`;
  const { account, usedMinutes, quotaMinutes, percent, limitMinutes, burnRatePerHour } = minutes;
  const free = key !== "github";
  const kind = minutesKind(key);
  const used = `${account || "This workspace"} has used ${count(usedMinutes)} of its ${count(quotaMinutes)} ${kind} (${usedPercent(minutes)}%)`;
  return reason === "minutes_limit"
    ? `${used}, past the ${limitName(percent, limitMinutes)} limit`
    : `${used}, and at ${count(burnRatePerHour ?? 0)} minutes an hour it could run out before ${free ? `${RUNNER_LABELS[key]}'s usage` : "GitHub's billing"} catches up`;
}
