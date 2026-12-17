// The plans each provider sells for GitHub Actions: what a month costs, what it includes and how
// the plans differ. The dashboard lists runner clouds by their cheapest plan for real CI and shows every plan
// on the provider's page, next to its machine prices. Nothing tells RelayRunner which plan a
// workspace is on, so nothing here is used to price jobs: costs still come from the price list
// (prices.ts), and the per-minute price shown beside a plan is read from it too.
//
// These live in code only as a small starting point. They will move to the database, so plans can
// be edited without a deploy and a workspace's own plan can be saved against them.
import { BASE_BOOK, listRate } from "./prices.ts";
import type { ProviderId } from "./index.ts";

export const PLATFORMS = ["x64", "arm", "mac", "win"] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface ProviderPlan {
  /** The plan's name, as the provider calls it. */
  name: string;
  /**
   * USD a month before any usage. Null when the provider prices it on request; left out where the
   * plan isn't bought for CI (GitHub's).
   */
  feeUsd?: number | null;
  /** What it includes for CI each month, in the provider's terms ("3,000 min", "$10 credit"). */
  included: string;
  /** What sets it apart from the provider's other plans (job-start limits, sizes), when anything. */
  limits?: string;
  /**
   * A free trial, or a free tier too small for real CI (one machine at a time), so the list's
   * Starts at skips it and shows the plan people need.
   */
  trial?: boolean;
}

export interface ProviderPlans {
  /** Cheapest first. The first is the one the list shows. */
  plans: readonly ProviderPlan[];
  /** What the limits column means for this provider, such as "Job starts". */
  limitsLabel?: string;
  /** A line under the plans: what's true of all of them. */
  note?: string;
  platforms: readonly Platform[];
  /** Where to sign up and connect the provider's GitHub App. */
  connectUrl?: string;
  /** USD for a 2 vCPU Linux minute, for providers the price list doesn't have. */
  perMinute?: number;
  /**
   * What you get without paying anything, recurring or once ("3,000 min a month", "$10 once, at
   * sign-up"). Left out when there's nothing free beyond a trial.
   */
  free?: string;
  /** Days of free trial on a paid plan, when there is one. */
  trialDays?: number;
  /** The page these were read from, and when. */
  source: string;
  checked: string;
}

/**
 * Plans for the third-party runner clouds you add by connecting their GitHub App and using their
 * label, plus GitHub's own. Read from each provider's pricing page on `checked`.
 */
export const PLANS: Partial<Record<ProviderId, ProviderPlans>> = {
  blacksmith: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "3,000 min a month" },
      { name: "Enterprise", feeUsd: null, included: "Custom" },
    ],
    note: "No concurrency limits on any plan.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://app.blacksmith.sh",
    free: "3,000 min a month",
    source: "https://www.blacksmith.sh/pricing",
    checked: "2026-11-29",
  },
  depot: {
    plans: [
      { name: "Developer", feeUsd: 20, included: "2,000 min a month" },
      { name: "Startup", feeUsd: 200, included: "20,000 min a month" },
      { name: "Business", feeUsd: null, included: "Custom" },
    ],
    note: "No free tier: paid plans start with a 7-day trial, and minutes come only with a plan. Developer is for 1 user. Concurrency is unlimited on every plan.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://depot.dev/sign-up",
    trialDays: 7,
    source: "https://depot.dev/pricing",
    checked: "2026-12-17",
  },
  namespace: {
    plans: [
      { name: "Developer", feeUsd: 0, included: "None", limits: "32 vCPU" },
      { name: "Team", feeUsd: 100, included: "100,000 unit min a month", limits: "64 vCPU" },
      { name: "Business", feeUsd: 250, included: "250,000 unit min a month", limits: "160 vCPU" },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "Linux at once",
    note: "A unit minute is 1 vCPU and 2 GB for a minute, so a 2 vCPU Linux runner uses 2 a minute. Windows counts double and macOS ten times, and Windows runners need Team or higher. New accounts get a 30-day trial with no card.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://cloud.namespace.so",
    // Its standard 2 vCPU shape (2x4, 2 unit minutes) on the pay-as-you-go Developer plan; minutes
    // inside a paid plan cost a third less. https://namespace.so/docs/architecture/compute/machine-shapes
    perMinute: 0.003,
    trialDays: 30,
    source: "https://namespace.so/pricing",
    checked: "2026-11-29",
  },
  warpbuild: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "$10 credit at sign-up" },
      { name: "Enterprise", feeUsd: null, included: "Custom" },
    ],
    note: "Job concurrency is unlimited.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://app.warpbuild.com",
    free: "$10 once, at sign-up",
    source: "https://www.warpbuild.com/pricing",
    checked: "2026-11-29",
  },
  ubicloud: {
    plans: [{ name: "Pay as you go", feeUsd: 0, included: "$2.50 credit a month" }],
    note: "Needs a card on file before it runs anything. New accounts get premium x64 runners by default, which cost more than standard, so RelayRunner prices x64 at premium. Premium can be turned off in Ubicloud's settings.",
    platforms: ["x64", "arm"],
    connectUrl: "https://console.ubicloud.com/?setup=github_actions",
    free: "$2.50 a month",
    source: "https://www.ubicloud.com/docs/about/pricing",
    checked: "2026-11-29",
  },
  boat: {
    plans: [
      { name: "$20 plan", feeUsd: 20, included: "$20 of VM time", limits: "100" },
      { name: "$100 plan", feeUsd: 100, included: "$105 of VM time", limits: "330" },
      { name: "$250 plan", feeUsd: 250, included: "$268 of VM time", limits: "672" },
      { name: "$500 plan", feeUsd: 500, included: "$545 of VM time", limits: "1,150" },
      { name: "$1,000 plan", feeUsd: 1000, included: "$1,110 of VM time", limits: "1,661" },
      { name: "$2,000 plan", feeUsd: 2000, included: "$2,250 of VM time", limits: "2,400" },
    ],
    limitsLabel: "Sandboxes at once",
    note: "CI needs the $20 plan or higher: on the free trial, or with no plan, Boat refuses each CI job. Organizations get no trial and pay the plan price once per seat. CI jobs are billed at Boat's CI rates out of the plan's VM time, then from the wallet at the same rates; unused time ends with the month. CI job starts are free and don't count toward start limits, only sandboxes at once. boat-large needs the $100 plan or higher, and boat-xlarge the $250 plan (accounts from before December 2026 keep xlarge from $100).",
    platforms: ["x64"],
    connectUrl: "https://boat.dev/dashboard?tab=ci",
    source: "https://docs.boat.dev/ci",
    checked: "2026-12-16",
  },
  // Listed runner clouds, read from their own pages on 2026-11-17.
  starsling: {
    plans: [{ name: "Pay as you go", feeUsd: 0, included: "2,000 min in the first month" }],
    note: "Free minutes count in 2 vCPU minutes, so a 4 vCPU minute uses 2. Concurrency is unlimited. GPU runners are available on request.",
    platforms: ["x64"],
    connectUrl: "https://runners.starsling.dev/login",
    free: "2,000 min, first month",
    source: "https://starsling.dev/pricing",
    checked: "2026-11-29",
  },
  monkci: {
    plans: [
      { name: "Free trial", feeUsd: 0, included: "5,000 min for 14 days", trial: true },
      { name: "Pro", feeUsd: 20, included: "5,000 min a month" },
      { name: "Max", feeUsd: 100, included: "20,000 min a month" },
      { name: "Custom", feeUsd: null, included: "Custom" },
    ],
    note: "The free plan is a 14-day trial, not a monthly allowance: builds stop when it ends or its minutes run out, unless you upgrade. On Pro and Max, jobs keep running past the included minutes and the rest is billed as extra usage. Pro shows $25 struck through next to $20, so $20 may be an offer. Users are unlimited. GitHub organizations only.",
    platforms: ["x64"],
    connectUrl: "https://app.monkci.com",
    trialDays: 14,
    source: "https://monkci.com/pricing",
    checked: "2026-12-17",
  },
  runloft: {
    plans: [{ name: "Pay as you go", feeUsd: 0, included: "3,000 Linux min a month" }],
    note: "Credit is prepaid from $5. Only Linux x64 at 2 and 4 vCPU runs today, up to 200 jobs at once. Larger sizes, Arm, Windows and macOS are priced on Runloft's page but not served yet; access is on request. Free minutes count in 2 vCPU minutes and don't cover Windows or macOS.",
    platforms: ["x64"],
    connectUrl: "https://runloft.dev/app/",
    free: "3,000 Linux min a month",
    source: "https://runloft.dev/pricing/",
    checked: "2026-11-29",
  },
  latchkey: {
    plans: [
      {
        name: "Developer",
        feeUsd: 5,
        included: "2,000 min a month",
        limits: "20 jobs, 1 repo, 1 seat",
      },
      {
        name: "Launch",
        feeUsd: 19,
        included: "4,000 min a month",
        limits: "40 jobs, 10 repos, 3 seats",
      },
      {
        name: "Scale",
        feeUsd: 49,
        included: "6,000 min a month",
        limits: "80 jobs, 40 repos, 5 seats",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "Jobs at once, repos, seats",
    note: "No free tier: new accounts get a 30-day trial on Launch with no card, then need a plan, and minutes come only with a plan. Minutes count as latchkey-small minutes. Extra seats are $5 each. GitHub organizations only.",
    platforms: ["x64"],
    connectUrl: "https://github.com/apps/latchkey-app",
    trialDays: 30,
    source: "https://latchkey.dev/pricing",
    checked: "2026-12-17",
  },
  berrybox: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "None", limits: "16 vCPU" },
      { name: "Build", feeUsd: 100, included: "$100 credit a month", limits: "64 vCPU" },
    ],
    limitsLabel: "At once",
    note: "Credit is prepaid, at least $20 at a time. Private repositories in GitHub organizations only.",
    platforms: ["x64"],
    connectUrl: "https://berrybox.io/login",
    source: "https://docs.berrybox.io/docs/teams-and-billing/billing",
    checked: "2026-11-29",
  },
  celesto: {
    plans: [
      {
        name: "Pay as you go",
        feeUsd: 0,
        included: "$5 trial credit, up to Memory (2 vCPU, 8 GB)",
      },
    ],
    note: "Credit is prepaid from $2.01. The trial credit lasts 30 days.",
    platforms: ["x64"],
    connectUrl: "https://celesto.ai/sign-up",
    free: "$5 once, for 30 days",
    source: "https://celesto.ai/pricing",
    checked: "2026-11-29",
  },
  instabox: {
    plans: [
      {
        name: "Free",
        feeUsd: 0,
        included: "None",
        limits: "1 machine, instabox-medium only, no macOS",
        trial: true,
      },
      {
        name: "Pro",
        feeUsd: 20,
        included: "$20 credit a month",
        limits: "100 machines, up to 8 vCPU",
      },
      {
        name: "Builder",
        feeUsd: 100,
        included: "$100 credit a month",
        limits: "200 machines, up to 16 vCPU",
      },
      {
        name: "Team",
        feeUsd: 500,
        included: "$500 credit a month",
        limits: "500 machines, up to 32 vCPU",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "At once",
    note: "Linux usage is $0.004 per vCPU-hour plus $0.00225 per GiB-hour, billed per second, on top of the plan. macOS jobs run on M6 Macs on paid plans at $0.04 a minute (instabox-macos) or $0.08 (instabox-macos-large, a whole Mac), rounded up to the whole minute per job. Each CI job is one machine start: Free 3 a minute, 50 an hour and 100 a day; Pro 30, 200, 500; Builder 50, 700, 2,500; Team 100, 1,200, 6,000. A job over the minute or hour waits, and one over the day is refused. On a paid plan an admin can allow extra starts at $0.05 each, up to a daily most of 2,500 on Pro, 12,500 on Builder and 30,000 on Team.",
    platforms: ["x64", "mac"],
    connectUrl: "https://instabox.sh",
    source: "https://instabox.sh/docs/account/pricing",
    checked: "2026-12-08",
  },
  lizard: {
    plans: [
      {
        name: "Trial",
        feeUsd: 0,
        included: "$5 usage for 7 days",
        limits: "5 jobs",
        trial: true,
      },
      { name: "Pro", feeUsd: 19, included: "$19 usage a month", limits: "40 vCPU" },
      { name: "Pro 5x", feeUsd: 99, included: "$99 usage a month", limits: "220 vCPU" },
      { name: "Pro 10x", feeUsd: 199, included: "$199 usage a month", limits: "440 vCPU" },
      { name: "Pro 25x", feeUsd: 499, included: "$499 usage a month", limits: "1,200 vCPU" },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "Running at once",
    note: "Plans cover all of Lizard (apps, databases, Sandboxes), and usage past the plan's is pay as you go, per second. The trial needs a card and runs 50 small, 20 medium and 10 large jobs, up to 5 at once. lizard-big (16 vCPU) runs on paid plans only. For organizations, and for personal accounts through the Lizard Personal Runners app.",
    platforms: ["x64"],
    connectUrl: "https://lizard.build/ci",
    trialDays: 7,
    source: "https://lizard.build/pricing",
    checked: "2026-12-16",
  },
  groundbox: {
    plans: [
      {
        name: "Free",
        feeUsd: 0,
        included: "3,000 min a month, and $5 usage once",
        limits: "20 jobs at once, up to 1 hour, no card",
      },
      {
        name: "Starter",
        feeUsd: 20,
        included: "$20 usage a month",
        limits: "20 jobs at once (60 when there's room), up to 6 hours",
      },
      {
        name: "Team",
        feeUsd: 200,
        included: "$240 usage a month",
        limits: "40 jobs at once, up to 6 hours",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    note: "Minutes count in 2 vCPU minutes, so a 4 vCPU minute uses 2. Usage past the plan's is pay as you go at Starter rates, billed per second. Starter is also $200 a year and Team $2,000 a year. Linux x64, Linux arm64, Windows and macOS, in public and private repos, for organizations and personal accounts. On the Free plan a Windows minute uses free minutes at 2x its size, so a 4 vCPU minute uses 4; a groundbox-macos minute uses 15 and a groundbox-macos-6vcpu minute 7.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://app.groundbox.dev",
    free: "3,000 min a month",
    source: "https://groundbox.dev/pricing",
    checked: "2026-12-16",
  },
  checklane: {
    plans: [
      {
        name: "Pay as you go",
        feeUsd: 0,
        included: "3,000 min a month",
        limits: "64 vCPUs at once",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    note: "Minutes count in 2 vCPU minutes, so a 4 vCPU minute uses 2. Past them, jobs run on prepaid credit (from $50, it doesn't expire); with neither left, a job waits 10 minutes for credit, then fails. Linux x64 only, for organizations and personal accounts.",
    platforms: ["x64"],
    connectUrl: "https://checklane.sh/docs",
    free: "3,000 min a month",
    source: "https://checklane.sh/docs/billing",
    checked: "2026-11-29",
  },
  avrea: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "$12 credit a month" },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    note: "Billed per second, with no per-seat fees. Concurrency caps start lower on the free credit and rise with paid usage. For organizations and personal accounts.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://console.avrea.com",
    free: "$12 a month",
    source: "https://avrea.com/pricing",
    checked: "2026-11-29",
  },
  luxor: {
    plans: [
      {
        name: "Starter",
        feeUsd: 0,
        included: "$100 credit once, with a card",
        limits: "250 vCPUs, machines up to 16 cores",
      },
      {
        name: "Growth",
        feeUsd: null,
        included: "Custom",
        limits: "1,000 vCPUs, machines up to 32 cores",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "At once",
    note: "Every workspace starts on Starter, pay as you go with no monthly fee. Growth and Enterprise are set up with Luxor's team, with volume pricing. Billed per second, with no minimums. macOS comes in two sizes, Half (9 vCPU) and Full (18 vCPU); the older size labels run as one of them. Linux x64 and macOS, no Arm.",
    platforms: ["x64", "mac"],
    connectUrl: "https://luxor.ai/docs/runners/quickstart",
    free: "$100 once, with a card",
    source: "https://luxor.ai/docs/pricing",
    checked: "2026-12-16",
  },
  flamewill: {
    plans: [
      {
        name: "Prepaid",
        feeUsd: 0,
        included: "Credit from $10, it doesn't expire",
      },
      { name: "Pro", feeUsd: null, included: "By invitation" },
    ],
    note: "No subscription and no free tier: an organization runs jobs once it has credit. Billed per minute of the job's steps plus its machine's setup, at most 2 minutes. Linux Arm only, for organizations.",
    platforms: ["arm"],
    connectUrl: "https://flamewill.com/docs/",
    source: "https://flamewill.com/pricing/",
    checked: "2026-11-29",
  },
  homemade: {
    plans: [
      {
        name: "Hobby",
        feeUsd: 0,
        included: "25 VM-hours a month",
        limits: "1 VM at once, nano and tiny only",
        trial: true,
      },
      { name: "Pro", feeUsd: 20, included: "$20 credit a month", limits: "No cap, every size" },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    note: "Runners count toward the plan's VM limits, and a job over a limit waits in the queue. Billed per second. Pro is $20 a month for each extra member. Linux x64 only, for organizations.",
    platforms: ["x64"],
    connectUrl: "https://docs.homemade.dev/ci-runners",
    free: "25 VM-hours a month, 1 VM",
    source: "https://docs.homemade.dev/pricing",
    checked: "2026-11-29",
  },
  jog: {
    plans: [
      {
        name: "Pay as you go",
        feeUsd: 0,
        included: "5,000 min a month",
        limits: "Needs prepaid credit",
      },
    ],
    note: "Minutes count in 2 vCPU minutes, so a 4 vCPU minute uses 2 and Jog Max uses twice its size, and they need credit loaded. Billed per second from prepaid credit; out of credit, jobs fail at start. Jog Max runs the same sizes on faster CPUs at twice the price. Linux x64 on Ubuntu 24.04 only, for organizations and personal accounts. New organizations may wait on a waitlist.",
    platforms: ["x64"],
    connectUrl: "https://usejog.com/account",
    free: "5,000 min a month",
    source: "https://usejog.com/pricing.md",
    checked: "2026-12-08",
  },
  heaven: {
    plans: [
      {
        name: "Pay as you go",
        feeUsd: 0,
        included: "None",
        limits: "Billed per second from your balance",
      },
    ],
    note: "Each job runs on a fresh Linux VM, billed per second at its size's rate while it runs; waiting in the queue is free. Sizes are 2, 4 or 8 vCPU with 2 GiB a vCPU, at $0.018, $0.0324 and $0.0648 an hour, and new connections default to 4 vCPU. Each connected repository gets its own runs-on label from Heaven's dashboard, with its size set on the connection. Private repositories only, in a funded project. Linux x64 only. Heaven's older pool service closes on December 24, 2026.",
    platforms: ["x64"],
    connectUrl: "https://heaven.dev/docs/github-actions-runners",
    source: "https://heaven.dev/pricing",
    checked: "2026-12-16",
  },
  tuist: {
    plans: [
      {
        name: "Air",
        feeUsd: 0,
        included: "100 macOS and 2,500 Linux min a month",
        limits:
          "Stops at the free minutes, with no card. 2 macOS jobs and 16 vCPU on Linux at once",
      },
      {
        name: "Pro",
        feeUsd: 0,
        included: "100 macOS and 2,500 Linux min a month",
        limits:
          "Then per minute: from $0.05 on macOS and $0.001 on Linux. 6 macOS jobs and 64 vCPU on Linux at once to start, growing with use",
      },
    ],
    note: "macOS and Linux have separate free minutes. Linux minutes count on a 2 vCPU · 8 GB runner, so a bigger one uses them faster. Billed per minute of job time; booting and cleanup are free. 100 GB of cache volumes free, then $0.10 per GB-month. Runners take labels from profiles, tuist-macos (8 vCPU, M5 Pro, Xcode picked on the profile) and tuist-linux (2 vCPU, Ubuntu 24.04) to start; other sizes are profiles you make. An account can resize its default profiles, so these prices assume the default sizes. Apple silicon macOS and Linux x64, for GitHub organizations only.",
    platforms: ["x64", "mac"],
    connectUrl: "https://tuist.dev",
    free: "100 macOS and 2,500 Linux min a month",
    source: "https://tuist.dev/pricing",
    checked: "2026-12-17",
  },
  bead: {
    plans: [{ name: "Pay as you go", feeUsd: 0, included: "None", limits: "Needs prepaid credit" }],
    note: "Billed per second from prepaid credit, with no minimum per job; RAM and disk are included in the per-vCPU price. A job starts once the organization's credit covers its full time limit. Linux x64 only, for organizations and personal accounts.",
    platforms: ["x64"],
    connectUrl: "https://docs.bead.run/use-cases/ci-cd",
    source: "https://bead.run/pricing",
    checked: "2026-12-12",
  },
  github: {
    plans: [
      { name: "Free", included: "$12 a month, about 2,000 Linux min" },
      { name: "Pro", included: "$18 a month, about 3,000 Linux min" },
      { name: "Team", included: "$18 a month, about 3,000 Linux min" },
      { name: "Enterprise Cloud", included: "$300 a month, about 50,000 Linux min" },
    ],
    note: "Each plan includes a dollar amount of runner time in private repositories, reset every billing cycle. Standard runners are free in public repositories.",
    platforms: ["x64", "arm", "mac", "win"],
    free: "2,000 min a month",
    source: "https://docs.github.com/en/billing/concepts/product-billing/github-actions",
    checked: "2026-11-29",
  },
};

/** The runner clouds the Providers page offers to add: GitHub's own runners need no adding. */
export const RUNNER_CLOUD_IDS = (Object.keys(PLANS) as ProviderId[]).filter(
  (id) => id !== "github",
);

export const providerPlans = (provider: string): ProviderPlans | undefined =>
  Object.hasOwn(PLANS, provider) ? PLANS[provider as ProviderId] : undefined;

// The 2 vCPU Linux runner each provider's per-minute price is quoted for.
const TWO_VCPU_LABEL: Partial<Record<ProviderId, string>> = {
  blacksmith: "blacksmith-2vcpu-ubuntu-2404",
  depot: "depot-ubuntu-24.04",
  warpbuild: "warp-ubuntu-latest-x64-2x",
  ubicloud: "ubicloud-standard-2",
  boat: "boat-small",
  starsling: "starsling-ubuntu-24.04-2",
  monkci: "monkci-ubuntu-24.04-2",
  runloft: "runloft-ubuntu-24.04",
  latchkey: "latchkey-small",
  berrybox: "berrybox-2vcpu-ubuntu-2404",
  celesto: "celesto-standard",
  instabox: "instabox-small",
  lizard: "lizard-small-ubuntu-2404",
  groundbox: "groundbox-2vcpu",
  checklane: "checklane-2vcpu",
  avrea: "avrea-ubuntu-24.04-2-vcpu",
  luxor: "luxor-ubuntu-small-2c-4g",
  // FlameWill has no x64, so its 2 vCPU Arm runner stands in.
  flamewill: "flamewill-2vcpu-8gb-ubuntu-2404",
  homemade: "homemade-tiny",
  jog: "jog-2vcpu",
  heaven: "heaven-2vcpu-ubuntu-2404",
  // A 2 vCPU · 8 GB runner; Tuist's smaller Linux shapes need a profile of their own.
  tuist: "tuist-linux",
  bead: "bead-small",
};

/** USD for a 2 vCPU Linux minute at list price, or null when unknown. */
export function twoVcpuMinute(provider: string): number | null {
  const label = TWO_VCPU_LABEL[provider as ProviderId];
  if (label) return listRate(BASE_BOOK, provider as ProviderId, label);
  return providerPlans(provider)?.perMinute ?? null;
}

/**
 * What the cheapest plan you can run real CI on costs a month: "$20/mo", or "Pay as you go" when
 * usage is all you pay. Trials and one-machine free tiers don't count.
 */
export function startsAt({ plans }: ProviderPlans): string {
  const fee = (plans.find((plan) => !plan.trial) ?? plans[0]!).feeUsd;
  return fee ? `$${fee.toLocaleString("en-US")}/mo` : "Pay as you go";
}
