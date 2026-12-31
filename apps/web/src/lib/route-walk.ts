import {
  dollars,
  accessText,
  backedUpText,
  fullText,
  githubBudgetText,
  minutesText,
  minutesUnknownText,
  notSharedText,
  usedPercent,
  heldText,
  providerFullText,
  runningLimitText,
  spendText,
  startLimitText,
  startsPerWindow,
  turnedOffText,
  unhealthyMachinesText,
  usageLimitText,
  type RouteWalk,
} from "@relayrunner/activity";
import {
  noSizeText,
  notProviderLabelText,
  personalAccountText,
  publicRepoText,
  BATCH_RELAY_TEXT,
  GITHUB_REFUSED_TEXT,
  providerSpendLimitText,
  methodDisabledText,
  RUNNER_LABELS,
  runningText,
  type RunnerKey,
} from "@relayrunner/runner-order";

// How the Activity page explains where a job went: a short reason after the runner, and one line
// per step when the reason is opened. Worded here from the stored walk, so the copy can change
// without touching stored data.

export type { RouteWalk } from "@relayrunner/activity";

const ANY_MACHINE = "self-hosted";

// `machine: self-hosted` asks for any machine, so its labels add nothing to the sentence.
function machineLabels(walk: RouteWalk) {
  const labels = walk.machine.filter((label) => label.toLowerCase() !== ANY_MACHINE);
  return labels.length ? labels.join(", ") : null;
}

// "atticus-mbp is paused", "a and b are paused", "3 machines are paused".
function pausedText(paused: string[] = []) {
  if (paused.length === 1) return `${paused[0]} is paused`;
  if (paused.length === 2) return `${paused[0]} and ${paused[1]} are paused`;
  return paused.length ? `${paused.length} machines are paused` : "machines are paused";
}

type SkippedStep = RouteWalk["skipped"][number];

// The label the relay asked a provider for, or the provider's name.
const runnerOf = (walk: RouteWalk, key: RunnerKey) => walk[key][0] ?? RUNNER_LABELS[key];

function shortSkip(walk: RouteWalk, step: SkippedStep): string | null {
  const { key, reason, paused, minutes, notShared = [], full = [] } = step;
  const kind = key === "github" ? "GitHub minutes" : `free ${RUNNER_LABELS[key]} minutes`;
  switch (reason) {
    case "minutes_limit":
      return minutes
        ? `${minutes.account || "this workspace"} at ${usedPercent(minutes)}% of ${kind}`
        : `past the ${kind} limit`;
    case "minutes_runway":
      return minutes
        ? `${minutes.account || "this workspace"} near its ${kind} limit`
        : `near the ${kind} limit`;
    case "minutes_unknown":
      return `${kind} unknown, strict limit`;
    case "machine_paused":
      return pausedText(paused);
    case "machine_not_shared":
      return notSharedText(notShared, true);
    case "machine_full":
      return fullText(full, true);
    case "machine_unhealthy":
      return unhealthyMachinesText(step.unhealthyMachines ?? [], true);
    case "github_rate_limited":
      return "GitHub API limit reached";
    case "no_machine": {
      const labels = machineLabels(walk);
      return labels ? `no idle machine with ${labels}` : "no idle machine";
    }
    case "public_repo":
      return "public repo";
    case "batch_relay":
      return "relay routes several jobs";
    case "personal_account":
      return "personal account";
    case "too_many_labels":
      return `${key} takes one label`;
    case "not_provider_label":
      return `not a ${RUNNER_LABELS[key]} label`;
    case "provider_unhealthy":
      return `${runnerOf(walk, key)} isn't starting jobs`;
    case "spend_limit":
      return step.spend
        ? `${step.spend.account} past its ${dollars(step.spend.limitUsd)} ${RUNNER_LABELS[key]} limit`
        : `past the ${RUNNER_LABELS[key]} spend limit`;
    case "start_limit":
      return step.starts
        ? `out of ${RUNNER_LABELS[key]} job starts (${startsPerWindow(step.starts)})`
        : `out of ${RUNNER_LABELS[key]} job starts`;
    case "provider_held":
      return `${RUNNER_LABELS[key]} would hold it`;
    case "sandbox_full":
      return `every ${RUNNER_LABELS[key]} sandbox in use`;
    case "provider_refused":
      return refusedShort(RUNNER_LABELS[key], step.refused?.outcome);
    case "provider_no_access":
      if (step.access?.cause === "not_installed")
        return `${RUNNER_LABELS[key]}'s app isn't installed`;
      return step.access?.cause === "slow"
        ? `${RUNNER_LABELS[key]} slow to start jobs`
        : `${RUNNER_LABELS[key]} can't see this repo`;
    case "no_size":
      return noSizeText(key, step.vcpus, step.platform);
    case "turned_off":
      return `${RUNNER_LABELS[key]} turned off`;
    case "github_refused":
      return "GitHub refusing jobs for billing";
    case "github_budget_spent":
      return "GitHub minutes and budget used up";
    case "provider_spend_limit":
      return `${RUNNER_LABELS[key]} refusing this account's jobs`;
    case "method_disabled":
      return `${RUNNER_LABELS[key]} not available right now`;
    case "backed_up":
      return step.backlog
        ? `${step.backlog.jobs} jobs waiting over ${step.backlog.minutes} min on ${RUNNER_LABELS[key]}`
        : `jobs waiting on ${RUNNER_LABELS[key]}`;
    case "running_limit":
      return step.running
        ? `${step.running.used} of ${runningText(step.running.limit, step.running.unit)} in use on ${RUNNER_LABELS[key]}`
        : `${RUNNER_LABELS[key]} running all this step allows`;
    case "provider_full":
      return step.room?.cause === "credit"
        ? `not enough ${RUNNER_LABELS[key]} credit free`
        : `no ${RUNNER_LABELS[key]} machine free`;
    case "usage_limit":
      return step.usage?.window === "minute"
        ? "past the workspace's relays-a-minute limit"
        : "past the workspace's relays-a-day limit";
    case "not_configured":
      // Leaving a provider out of the relay is a choice, not news.
      return null;
  }
}

function longSkip(walk: RouteWalk, step: SkippedStep): string {
  const { key, reason, paused = [], minutes, notShared = [], full = [] } = step;
  switch (reason) {
    case "minutes_limit":
    case "minutes_runway":
      return minutesText(reason, minutes, key);
    case "minutes_unknown":
      return minutesUnknownText(step.unknownMinutes, key);
    case "machine_paused": {
      const labels = machineLabels(walk);
      const fits = labels ? `with ${labels}` : "that fits";
      return paused.length === 1
        ? `the only machine ${fits}, ${paused[0]}, is paused`
        : `every machine ${fits} is paused (${paused.join(", ")})`;
    }
    case "machine_not_shared":
      return notSharedText(notShared);
    case "machine_full":
      return fullText(full);
    case "machine_unhealthy":
      return `${unhealthyMachinesText(step.unhealthyMachines ?? [])}, until a job gets past setup there`;
    case "github_rate_limited":
      return "GitHub's API limit for this org was reached, so no machine could be checked";
    case "no_machine": {
      const labels = machineLabels(walk);
      return labels
        ? `no machine with ${labels} was online and idle`
        : "no machine was online and idle";
    }
    case "public_repo":
      return publicRepoText(key);
    case "batch_relay":
      return BATCH_RELAY_TEXT;
    case "personal_account":
      return personalAccountText(key);
    case "too_many_labels":
      return `${key} takes one label, not ${walk[key].join(", ")}`;
    case "not_provider_label":
      return `${key} ${notProviderLabelText(key, walk[key])}`;
    case "provider_unhealthy": {
      const jobs = step.unhealthy ? `the last ${step.unhealthy.misses} jobs` : "recent jobs";
      return `${jobs} on ${runnerOf(walk, key)} didn't start, so the Router is skipping it for now`;
    }
    case "spend_limit":
      return spendText(RUNNER_LABELS[key], step.spend);
    case "start_limit":
      return startLimitText(RUNNER_LABELS[key], step.starts);
    case "provider_held":
      return heldText(RUNNER_LABELS[key], step.held);
    case "sandbox_full":
      return `${RUNNER_LABELS[key]} was running all ${step.sandbox?.max ?? "its"} sandboxes, so the job went to the next runner`;
    case "provider_refused":
      return `${refusedShort(RUNNER_LABELS[key], step.refused?.outcome)}${step.refused?.code ? ` (${step.refused.code})` : ""}, so the job went to the next runner`;
    case "provider_no_access":
      return accessText(RUNNER_LABELS[key], step.access);
    case "no_size":
      return noSizeText(key, step.vcpus, step.platform);
    case "turned_off":
      return turnedOffText(RUNNER_LABELS[key]);
    case "usage_limit":
      return usageLimitText(step.usage);
    case "github_refused":
      return `${GITHUB_REFUSED_TEXT}, so the Router skips GitHub until a trial job goes through`;
    case "github_budget_spent":
      return githubBudgetText(step.githubBudget);
    case "provider_spend_limit":
      return `${providerSpendLimitText(RUNNER_LABELS[key])}, so the Router skips it until a trial job goes through`;
    case "method_disabled":
      return `${methodDisabledText(RUNNER_LABELS[key])}, so the job went to the next runner`;
    case "backed_up":
      return `${backedUpText(RUNNER_LABELS[key], step.backlog)}, so the job went to the next runner`;
    case "running_limit":
      return `${runningLimitText(RUNNER_LABELS[key], step.running)}, so the job went to the next runner`;
    case "provider_full":
      return `${providerFullText(RUNNER_LABELS[key], step.room)}, so the job went to the next runner`;
    case "not_configured":
      return `the relay doesn't set ${key}`;
  }
}

export type WalkTone = "fallback" | "info";

/**
 * The short reason shown after a routed job's runner, or null when there's nothing to say (the
 * first step the relay set took it, and nothing it set was ignored). `fallback` when a step the
 * relay asked for couldn't take the job.
 */
export function walkSummary(walk: RouteWalk): { text: string; tone: WalkTone } | null {
  const parts: string[] = [];
  // Said last: the other steps are why it got the job.
  let lastResort: string | null = null;
  let tone: WalkTone = "info";
  for (const step of walk.skipped) {
    const text = shortSkip(walk, step);
    if (step.lastResort) lastResort = `${text}, but nothing else could take the job`;
    else if (text) parts.push(text);
    if (
      !["not_configured", "public_repo", "batch_relay", "personal_account", "turned_off"].includes(
        step.reason,
      )
    )
      tone = "fallback";
  }
  if (lastResort) parts.push(lastResort);
  for (const key of walk.notInOrder) parts.push(`${key} is set but not in ${orderName(walk)}`);
  return parts.length ? { text: parts.join("; "), tone } : null;
}

export interface WalkLine {
  // The step's place in the runner order, or null for a provider outside it.
  position: number | null;
  key: RunnerKey;
  // A Self-hosted step narrowed to personal or shared runners.
  runners?: SkippedStep["runners"];
  state: "skipped" | "ran" | "not_tried";
  text: string;
}

/**
 * One line per step the pick looked at, in order, then the providers the order leaves out.
 * `runner` names where the answering step sent the job: its line reads "on <runner>".
 */
export function walkLines(walk: RouteWalk, runner: string | null): WalkLine[] {
  const on = runner ? `on ${runner}` : "";
  const lines: WalkLine[] = walk.skipped.map((step, index) => ({
    position: index + 1,
    key: step.key,
    runners: step.runners,
    state: step.lastResort ? "ran" : "skipped",
    text: step.lastResort
      ? [on, `as a last resort: ${shortSkip(walk, step)}`].filter(Boolean).join(" ")
      : longSkip(walk, step),
  }));
  if (walk.step && !walk.skipped.some((step) => step.lastResort))
    lines.push({
      position: lines.length + 1,
      key: walk.step,
      state: "ran",
      text: on,
    });
  // Once a runner took the job, the providers its labels name but the order leaves out are noise:
  // a relay often lists every provider. They only help explain a job nothing could take.
  if (!walk.step)
    for (const key of walk.notInOrder)
      lines.push({
        position: null,
        key,
        state: "not_tried",
        text: `not in ${orderName(walk, false)}`,
      });
  return lines;
}

/** The order the pick walked: its relay's router config's, the repo's own (#709), or the workspace's. */
export function orderName(walk: RouteWalk, short = true) {
  if (walk.router) return `the ${walk.router} router config's order`;
  if (walk.ownOrder) return short ? "this repo's order" : "this repo's own runner order";
  return short ? "your order" : "your runner order";
}

export const NO_RUNNER_PREFIX = "No runner available: ";

/** A failed relay's message without the "No runner available:" GitHub shows it with. */
export function failureText(reason: string) {
  const text = reason.startsWith(NO_RUNNER_PREFIX) ? reason.slice(NO_RUNNER_PREFIX.length) : reason;
  return text.replace(/`/g, "").replace(/\.$/, "");
}

/**
 * Job names as a phrase: "build", "build and test", "build, test and deploy", or "build, test and 3
 * more" past three. Null for none.
 */
export function jobNames(names: string[]): string | null {
  if (names.length === 0) return null;
  if (names.length === 1) return names[0] ?? null;
  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

// What a provider's API answered when the Router asked it for a runner and it said no.
function refusedShort(name: string, outcome: string | undefined) {
  switch (outcome) {
    case "full":
      return `${name} was full`;
    case "cannot_serve":
      return `${name} can't run this job`;
    case "payment_required":
      return `${name} wants payment`;
    case "unauthorized":
      return `${name} refused RelayRunner's key`;
    case "no_answer":
      return `${name} didn't answer in 10 seconds`;
    case "balance_low":
      return `Balance too low for ${name}`;
    default:
      return `${name} couldn't start a runner`;
  }
}
