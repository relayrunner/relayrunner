/**
 * What went wrong when jobs couldn't route, as the start of a headline: "build-mac was paused",
 * "Depot couldn't access acme/api". The Overview's warning and the alert email's subject both finish
 * it with "…, so 12 jobs couldn't run". In the past tense, since it may be fixed by now. Shorter than the failed job's own message (noRunnerReason
 * in src/routing/routing.ts), and about every job that failed this way, not one.
 */
import { dollars, notSharedText, relaysPerWindow } from "@relayrunner/activity";
import { SHAPE_PLATFORM_NAMES } from "@relayrunner/providers";
import { personalAccountText, RUNNER_LABELS } from "@relayrunner/runner-order";
import type { FailureReason, SetupReason } from "@relayrunner/api-types";
import type { SkippedStep } from "../routing/routing.ts";

/**
 * One failed job: the skip it's counted under (none for a setup problem), the router config it
 * asked for when there's none by that name, and its repo.
 */
export type FailedPick = {
  skip: SkippedStep | null;
  router?: string;
  repository: string | null;
};

/** The cause the picks share, newest first, or null when there's nothing more specific to say. */
export function unroutableCause(reason: FailureReason, picks: FailedPick[]): string | null {
  const repos = counted(
    unique(picks.flatMap(({ repository }) => repository ?? [])),
    "repo",
    "your repos",
  );
  if (reason.kind === "setup") {
    const router = shared(picks.map((pick) => pick.router));
    return setupCause(reason.reason, repos, router);
  }
  return skipCause(
    picks.flatMap(({ skip }) => skip ?? []),
    repos,
  );
}

function setupCause(reason: SetupReason, repos: string, router: string | undefined): string | null {
  switch (reason) {
    case "install_suspended":
      return "RelayRunner was paused on GitHub";
    case "no_repo_access":
      return `RelayRunner couldn't access ${repos}`;
    case "runner_group":
      return `Your GitHub runner group left out ${repos}`;
    case "unreadable_job":
      return "RelayRunner couldn't read the job from GitHub";
    case "unknown_router":
      return router
        ? `There was no router config named ${router}`
        : "The relays asked for router configs that don't exist";
    case "other":
      return null;
  }
}

function skipCause(skips: SkippedStep[], repos: string): string | null {
  const [latest] = skips;
  if (!latest) return null;
  const { key } = latest;
  const name = RUNNER_LABELS[key];
  // An old event can name a provider that has since gone.
  if (!name) return null;
  switch (latest.reason) {
    case "machine_paused": {
      const machines = unique(skips.flatMap((skip) => skip.paused ?? []));
      return `${machineNames(machines)} ${machines.length === 1 ? "was" : "were"} paused`;
    }
    case "no_machine":
      return "No matching self-hosted machine was online and idle";
    case "machine_full": {
      const machines = unique(skips.flatMap((skip) => skip.full ?? []).map((m) => m.machine));
      return `${machineNames(machines)} ${machines.length === 1 ? "was" : "were"} full`;
    }
    case "machine_not_shared": {
      const machines = new Map(
        skips.flatMap((skip) => skip.notShared ?? []).map((m) => [m.machine, m]),
      );
      return machines.size
        ? notSharedText([...machines.values()], true)
        : "Your machines only run their owners' jobs";
    }
    case "machine_unhealthy": {
      const unhealthy = skips.flatMap((skip) => skip.unhealthyMachines ?? []);
      const machines = unique(unhealthy.map((m) => m.machine));
      if (machines.length === 1 && unhealthy[0]?.cause === "disk_full")
        return `${machines[0]}'s disk was full`;
      return `${machineNames(machines)} kept failing jobs in setup`;
    }
    case "github_rate_limited":
      return "GitHub's API limit was reached";
    case "minutes_limit":
      return `${name} was over its minutes limit`;
    case "minutes_runway":
      return `${name} was about to run out of minutes`;
    case "minutes_unknown":
      return `${name} had a strict minutes limit and its usage couldn't be checked`;
    case "spend_limit": {
      const limit = shared(skips.map((skip) => skip.spend?.limitUsd));
      return limit === undefined
        ? `${name} was over its spend limit`
        : `${name} was over the ${dollars(limit)} limit you set`;
    }
    case "provider_spend_limit":
      return `${name} was refusing this account's jobs, usually over a spend limit or used-up free minutes`;
    case "github_budget_spent":
      return "GitHub's included minutes and budget were used up";
    case "github_refused":
      return "GitHub refused jobs over a billing problem";
    case "start_limit":
      return `${name} had no job starts left on its plan`;
    case "provider_held": {
      const held = shared(skips.map((skip) => skip.held?.reason));
      return `${name} ${held ? HELD[held] : "wouldn't run this account's jobs"}`;
    }
    case "usage_limit": {
      const window = shared(skips.map((skip) => skip.usage?.window));
      return latest.usage && window
        ? `Your workspace passed its limit of ${relaysPerWindow(latest.usage)}`
        : "Your workspace passed its relay limit";
    }
    case "no_size":
      return noSizeCause(name, skips);
    case "provider_no_access":
      // The Router only saw that the provider didn't start the repos' jobs, not why, unless its App
      // is missing.
      return skips.every((skip) => !skip.access || skip.access.cause === "not_installed")
        ? `${name} couldn't access ${repos}`
        : `${name} didn't start jobs from ${repos}`;
    case "provider_refused":
      return refusedCause(name, shared(skips.map((skip) => skip.refused?.outcome)));
    case "provider_unhealthy":
      return `${name} wasn't starting jobs`;
    case "sandbox_full":
      return `${name} was running all its sandboxes`;
    case "backed_up":
      return `Jobs on ${name} were waiting too long for a runner`;
    case "provider_full":
      return shared(skips.map((skip) => skip.room?.cause)) === "credit"
        ? `${name} didn't have enough credit to start the job`
        : `${name} had no room to start the job`;
    case "running_limit":
      return skips.every((skip) => skip.running?.plan)
        ? `${name} had no room for the job under its limit on your account`
        : `${name} was at the limit on running jobs you set`;
    case "turned_off":
      return `${name} was turned off in the runner order`;
    case "method_disabled":
      return `${name} wasn't available through RelayRunner`;
    case "public_repo":
      return key === "machine"
        ? "Self-hosted machines don't take jobs from public repos"
        : `${name} didn't take jobs from public repos`;
    case "personal_account":
      return personalAccountText(key);
    case "batch_relay":
      return "Self-hosted machines don't take jobs from a relay that routes several";
    case "too_many_labels":
      return `The relay sets more than one label for ${name}`;
    case "not_provider_label":
      return `The relay sets a label for ${name} that it doesn't have`;
    case "not_configured":
      return `The relay doesn't set a label for ${name}`;
  }
}

const HELD = {
  account_held: "held this account's jobs",
  account_suspended: "suspended this account",
  spend_cap: "was at the spend cap set in its dashboard",
  out_of_credit: "was out of free minutes and credit",
  no_credit: "was out of credit",
  paused: "was paused in its dashboard",
  app_suspended: "had its GitHub App suspended on this account",
  size_needs_plan: "needed a higher plan for a runner this big",
} as const;

function noSizeCause(name: string, skips: SkippedStep[]) {
  const vcpus = shared(skips.map((skip) => skip.vcpus));
  const platform = shared(skips.map((skip) => skip.platform));
  if (!platform && skips.some((skip) => skip.platform)) return `${name} had no runner that fit`;
  const runner = [vcpus && `${vcpus} vCPU`, platform && SHAPE_PLATFORM_NAMES[platform], "runner"]
    .filter(Boolean)
    .join(" ");
  // A skip has no vCPUs when the provider has no runner on the platform at all.
  const noPlatform = platform && skips.every((skip) => !skip.vcpus);
  return `${name} had no ${runner}${vcpus || noPlatform ? "" : " big enough"}`;
}

function refusedCause(
  name: string,
  outcome: NonNullable<SkippedStep["refused"]>["outcome"] | undefined,
) {
  if (outcome === "full") return `${name} was full`;
  if (outcome === "balance_low") return `Your balance was too low for ${name}`;
  if (outcome === "no_answer") return `${name} didn't answer`;
  return `${name} couldn't start a runner`;
}

const unique = <T>(values: T[]) => [...new Set(values)];

/** The value every job has, or undefined when they differ. */
function shared<T>(values: (T | undefined)[]) {
  const [only, ...rest] = unique(values);
  return rest.length ? undefined : only;
}

/** "build-mac" for one, "3 machines" for several, or `none` when none is named. */
function counted(names: string[], noun: string, none: string) {
  if (names.length === 0) return none;
  return names.length === 1 ? names[0]! : `${names.length} ${noun}s`;
}

const machineNames = (names: string[]) => counted(names, "machine", "Your self-hosted machines");
