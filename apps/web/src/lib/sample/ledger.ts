// The sample workspace's CI: one list of jobs and where they ran, which every report in lib/sample
// adds up its own way, so a total on one page matches the same total on another. To change what the
// sample workspace runs, change JOBS here.
import type { JobTypeSource } from "@relayrunner/api-types";
import {
  BASE_BOOK,
  billedJobSeconds,
  listRate,
  type ProviderId,
  type RunnerPlatform,
} from "@relayrunner/providers";
import { FREE_MINUTES } from "@relayrunner/runner-order";
import { DAY_MS } from "../job-times.ts";
import type { FlowRoute } from "../router-flow";
import { linuxPrice } from "./shared.ts";

export type SampleRunner = {
  /** The key the API files its jobs under, such as `github:linux-2-core`. */
  key: string;
  label: string;
  /** A provider's id, or `machine` for the workspace's own. */
  provider: ProviderId | "machine";
  system: RunnerPlatform | "gpu";
  vcpus: number;
  /** USD a minute at list price. Nothing on a machine. */
  perMinute: number;
};

function hosted(
  provider: ProviderId,
  label: string,
  vcpus: number,
  system: RunnerPlatform = "linux",
): SampleRunner {
  const perMinute =
    system === "linux" ? linuxPrice(provider, vcpus) : listRate(BASE_BOOK, provider, label);
  return { key: `${provider}:${label}`, label, provider, system, vcpus, perMinute: perMinute ?? 0 };
}

const machine = (id: string, label: string, vcpus: number, system: RunnerPlatform = "linux") =>
  ({ key: `machine:${id}`, label, provider: "machine", system, vcpus, perMinute: 0 }) as const;

/** A GitHub-hosted runner by its rate in the price book. */
const githubHosted = (
  rate: string,
  label: string,
  system: SampleRunner["system"],
  vcpus: number,
): SampleRunner => ({
  key: `github:${rate}`,
  label,
  provider: "github",
  system,
  vcpus,
  perMinute: BASE_BOOK.usd("github", rate, Date.now()) ?? 0,
});

/** Where the sample's jobs run. The machines are the ones in machines.ts. */
export const RUNNERS = {
  ciBox: machine("sample-linux", "ci-box", 8),
  adaMbp: machine("sample", "ada-mbp", 4),
  studioMini: machine("sample-mini", "studio-mini", 4),
  build01: machine("sample-github", "build-01", 4),
  github2: githubHosted("linux-2-core", "ubuntu-latest", "linux", 2),
  githubMac: githubHosted("macos", "macOS", "macos", 3),
  githubWindows: githubHosted("windows-2-core", "windows-latest", "windows", 2),
  githubGpu: githubHosted("linux-4-core-gpu", "gpu-4-core", "gpu", 4),
  blacksmith2: hosted("blacksmith", "blacksmith-2vcpu-ubuntu-2404", 2),
  blacksmith4: hosted("blacksmith", "blacksmith-4vcpu-ubuntu-2404", 4),
  blacksmith8: hosted("blacksmith", "blacksmith-8vcpu-ubuntu-2404", 8),
  blacksmith16: hosted("blacksmith", "blacksmith-16vcpu-ubuntu-2404", 16),
  blacksmithArm8: hosted("blacksmith", "blacksmith-8vcpu-ubuntu-2404-arm", 8, "arm"),
  // Bigger than any GitHub Arm runner.
  blacksmithArm96: hosted("blacksmith", "blacksmith-96vcpu-ubuntu-2404-arm", 96, "arm"),
  depot4: hosted("depot", "depot-ubuntu-24.04-4", 4),
  depotMac: hosted("depot", "depot-macos-latest", 8, "macos"),
  ubicloud2: hosted("ubicloud", "ubicloud-standard-2", 2),
} satisfies Record<string, SampleRunner>;

/** The repos, each with its id. */
export const REPOSITORIES = {
  "acme/app": 1,
  "acme/site": 2,
  "acme/api": 3,
  "acme/ios": 4,
  "acme/docs": 5,
  "acme/infra": 6,
} as const;

type Place = [runner: keyof typeof RUNNERS, route: FlowRoute, runs: number];
type Repository = keyof typeof REPOSITORIES;
type SampleJob = {
  repository: Repository;
  workflow: string;
  job: string;
  /** Its job type, null for a job nothing has sorted yet, and what sorted it. */
  type: string | null;
  typeBy: JobTypeSource | null;
  /** About how long it takes on a hosted runner of its size, whoever hosts it. */
  seconds: number;
  /** Where it ran over 30 days. */
  places: Place[];
};

const job = (
  [repository, workflow, name]: [Repository, string, string],
  [type, typeBy]: [string, JobTypeSource] | [null, null],
  seconds: number,
  places: Place[],
): SampleJob => ({ repository, workflow, job: name, type, typeBy, seconds, places });

const JOBS: SampleJob[] = [
  job(["acme/app", "CI", "lint"], ["lint", "name"], 41, [
    ["ciBox", "first", 960],
    ["github2", "machines", 180],
    ["blacksmith2", "limit", 60],
  ]),
  job(["acme/app", "CI", "typecheck"], ["lint", "ai"], 92, [
    ["ciBox", "first", 720],
    ["adaMbp", "first", 260],
    ["github2", "machines", 130],
    ["blacksmith2", "limit", 90],
  ]),
  job(["acme/app", "CI", "test"], ["test", "name"], 190, [
    ["ciBox", "first", 520],
    ["adaMbp", "first", 310],
    ["blacksmith4", "machines", 290],
    ["depot4", "limit", 80],
  ]),
  job(["acme/app", "CI", "build"], ["build", "name"], 150, [
    ["blacksmith4", "first", 860],
    ["depot4", "limit", 320],
  ]),
  job(["acme/app", "E2E", "e2e"], ["e2e", "name"], 372, [
    ["blacksmith16", "first", 480],
    ["ciBox", "waited", 40],
  ]),
  job(["acme/app", "Release", "publish"], ["deploy", "ai"], 125, [["github2", "direct", 62]]),
  job(["acme/app", "Release", "build (windows)"], ["build", "name"], 260, [
    ["githubWindows", "direct", 62],
  ]),
  job(["acme/api", "CI", "lint"], ["lint", "name"], 38, [
    ["ciBox", "first", 640],
    ["github2", "machines", 140],
  ]),
  job(["acme/api", "CI", "test"], ["test", "name"], 230, [
    ["ciBox", "first", 430],
    ["build01", "first", 110],
    ["blacksmith8", "machines", 260],
  ]),
  job(["acme/api", "CI", "integration"], ["test", "ai"], 165, [
    ["studioMini", "first", 340],
    ["blacksmith4", "machines", 210],
    ["depot4", "limit", 100],
  ]),
  job(["acme/api", "Docker", "image"], ["build", "ai"], 240, [["blacksmithArm8", "first", 270]]),
  job(["acme/api", "Deploy", "migrate"], ["deploy", "ai"], 118, [["blacksmith2", "direct", 124]]),
  job(["acme/api", "Nightly", "benchmarks"], [null, null], 840, [["githubGpu", "direct", 30]]),
  job(["acme/api", "Nightly", "load-test"], ["test", "ai"], 420, [
    ["blacksmithArm96", "direct", 20],
  ]),
  job(["acme/ios", "CI", "swiftlint"], ["lint", "name"], 44, [
    ["adaMbp", "first", 170],
    ["ubicloud2", "machines", 80],
  ]),
  job(["acme/ios", "CI", "build-simulator"], ["build", "name"], 214, [["depotMac", "first", 140]]),
  job(["acme/ios", "CI", "test-ios"], ["test", "name"], 545, [["githubMac", "first", 110]]),
  job(["acme/ios", "Release", "build-ios-archive"], ["build", "name"], 1120, [
    ["githubMac", "direct", 62],
  ]),
  job(["acme/site", "Preview", "build"], ["build", "name"], 108, [
    ["ciBox", "first", 210],
    ["github2", "machines", 90],
  ]),
  job(["acme/site", "Preview", "e2e"], ["e2e", "name"], 240, [
    ["ciBox", "first", 200],
    ["github2", "machines", 88],
  ]),
  job(["acme/site", "Preview", "lighthouse"], ["test", "ai"], 70, [
    ["ciBox", "first", 190],
    ["github2", "machines", 70],
  ]),
  job(["acme/docs", "Build", "build"], ["build", "name"], 88, [["github2", "direct", 300]]),
  job(["acme/infra", "Terraform", "plan"], ["plan", "repo"], 104, [["github2", "direct", 130]]),
];

/** The public one, whose jobs GitHub runs for free. */
export const PUBLIC_REPO = "acme/docs";

// How the workspace's own machines compare with a hosted runner.
export const MACHINE_SPEED = 0.55;

// How much longer or shorter than usual a job's runs take: 20 runs in order, the 10th and 11th
// around its usual time and the 18th 1.6 times it.
const LENGTHS = [
  0.53, 0.6, 0.67, 0.73, 0.79, 0.84, 0.88, 0.92, 0.96, 0.99, 1.01, 1.05, 1.1, 1.16, 1.23, 1.31,
  1.42, 1.6, 1.8, 2.2,
];

/** The share of runs that fail, on every runner. */
export const FAILED = 0.038;

/** A job on one of the runners it ran on, over a window. */
export type Lane = Omit<SampleJob, "places"> & {
  runner: SampleRunner;
  route: FlowRoute;
  runs: number;
  /** How long its runs took in all, in seconds. */
  runSeconds: number;
  /** Billed minutes: every run rounded up as its provider bills. */
  minutes: number;
  /** At list price. */
  cost: number;
};

/** How long each twentieth of a lane's runs took, in seconds. */
export const laneLengths = (lane: Pick<Lane, "seconds">) =>
  LENGTHS.map((length) => lane.seconds * length);

const billedSeconds = ({ provider, label }: SampleRunner, seconds: number) =>
  provider === "machine"
    ? Math.ceil(seconds / 60) * 60
    : billedJobSeconds(provider, label, seconds * 1000);

/** The jobs over the `days` before now: every report scales the same 30 days. */
export function sampleLanes(days: number): Lane[] {
  return JOBS.flatMap(({ places, ...rest }) =>
    places.map(([name, route, runs]): Lane => {
      const runner: SampleRunner = RUNNERS[name];
      const seconds = rest.seconds * (runner.provider === "machine" ? MACHINE_SPEED : 1);
      const scaled = Math.round((runs * days) / 30);
      const lengths = laneLengths({ seconds });
      const billed = sum(lengths, (each) => billedSeconds(runner, each) / 60) / LENGTHS.length;
      const minutes = Math.round(scaled * billed);
      const free = rest.repository === PUBLIC_REPO && runner.provider === "github";
      return {
        ...rest,
        seconds,
        runner,
        route,
        runs: scaled,
        runSeconds: (scaled * sum(lengths, (each) => each)) / LENGTHS.length,
        minutes,
        cost: free ? 0 : minutes * runner.perMinute,
      };
    }),
  ).filter((lane) => lane.runs > 0);
}

export const sum = <T>(rows: T[], value: (row: T) => number) =>
  rows.reduce((total, row) => total + value(row), 0);

/** Runs, time and list price of some lanes. */
export const tally = (lanes: Lane[]) => ({
  runs: sum(lanes, (lane) => lane.runs),
  runSeconds: sum(lanes, (lane) => lane.runSeconds),
  minutes: sum(lanes, (lane) => lane.minutes),
  cost: sum(lanes, (lane) => lane.cost),
});

/** Lanes by `key`, the most runs first. */
export function groupLanes(lanes: Lane[], key: (lane: Lane) => string): [string, Lane[]][] {
  const groups = new Map<string, Lane[]>();
  for (const lane of lanes) groups.set(key(lane), [...(groups.get(key(lane)) ?? []), lane]);
  return [...groups].sort(([, a], [, b]) => tally(b).runs - tally(a).runs);
}

/** A lane's job, and its workflow, for `groupLanes`. */
export const jobOf = (lane: Lane) => [lane.repository, lane.workflow, lane.job].join(" ");
export const workflowOf = (lane: Lane) => [lane.repository, lane.workflow].join(" ");

/** How often one workflow ran: as often as its busiest job. */
export const workflowRuns = (lanes: Lane[]) =>
  Math.max(0, ...groupLanes(lanes, jobOf).map(([, each]) => tally(each).runs));

/** Whether the Router picked the runner, rather than the workflow naming it. */
export const isRouted = (lane: Pick<Lane, "route">) => lane.route !== "direct";

/** The router config the job's relay asks for, or null. */
export const routerOf = ({ repository, job }: Pick<Lane, "repository" | "job">) =>
  repository === "acme/api" && job === "lint"
    ? "lite"
    : repository === "acme/site" &&
        typeof window !== "undefined" &&
        (/sample=(moved|named)/.test(window.location.search) ||
          (window.location.search.includes("sample=one-default") && job !== "e2e"))
      ? "previews"
      : null;

/** Whether an order routed a lane: a router config's, or else a repo's own or the workspace's. */
export function routedBy(
  lane: Lane,
  { repo, router, ownOrders }: { repo: string | null; router: string | null; ownOrders: string[] },
) {
  if (!isRouted(lane) || routerOf(lane) !== router) return false;
  if (router) return true;
  return repo ? lane.repository === repo : !ownOrders.includes(lane.repository);
}

/** The time `share` of these lanes' runs finish within, in seconds. */
export function lengthAt(lanes: Lane[], share: number) {
  const lengths = lanes
    .flatMap((lane) => laneLengths(lane).map((seconds) => ({ seconds, runs: lane.runs })))
    .sort((a, b) => a.seconds - b.seconds);
  let left = sum(lengths, (each) => each.runs) * share;
  return lengths.find((each) => (left -= each.runs) <= 0)?.seconds ?? 0;
}

/**
 * How long a hosted runner's jobs usually take by its size, whoever hosts it, in seconds: the middle
 * of every hosted job that size. The numbers are made up and the providers are real, so none looks
 * faster than another (docs/demo.md), as it would from the jobs each happened to get.
 */
export function hostedSeconds({ system, vcpus }: SampleRunner, share = 0.5) {
  const same = sampleLanes(30).filter(
    ({ runner }) =>
      runner.provider !== "machine" && runner.system === system && runner.vcpus === vcpus,
  );
  return Math.round(lengthAt(same, share));
}

/** `total` split across `weights`, in whole numbers that add up to it. */
export function spread(total: number, weights: number[]) {
  const all = sum(weights, (weight) => weight) || 1;
  // Rounding the running total keeps every part whole, none below zero, and the last one exact.
  let run = 0;
  let given = 0;
  return weights.map((weight) => {
    run += weight;
    const part = Math.round((total * run) / all) - given;
    given += part;
    return part;
  });
}

/** How many days of this month there have been, in UTC as plans and included minutes count. */
export function daysThisMonth(now = new Date()) {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  return Math.max(1, Math.round((now.getTime() - start) / DAY_MS));
}

// The minutes a month that come with each provider's free plan, on its 2 vCPU Linux runners.
export const INCLUDED_MINUTES = { github: 2000, blacksmith: FREE_MINUTES.blacksmith };

/** The included minutes used over `days`, what they'd have cost, and what all of them would. */
export function includedUsed(provider: keyof typeof INCLUDED_MINUTES, days = daysThisMonth()) {
  const lanes = sampleLanes(days).filter(
    (lane) => lane.runner.provider === provider && lane.runner.system === "linux" && lane.cost > 0,
  );
  // A bigger runner uses them up faster, at the same price a vCPU.
  const small = linuxPrice(provider, 2) ?? 0;
  const minutes = Math.round(sum(lanes, (lane) => lane.cost) / small);
  // A window longer than any month has more than one month's.
  const limit = INCLUDED_MINUTES[provider] * (days > 31 ? days / 30 : 1);
  const used = Math.min(limit, minutes);
  return { minutes: used, cost: used * small, limitCost: limit * small };
}
