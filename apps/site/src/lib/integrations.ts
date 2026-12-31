// The integration pages (src/pages/integrations/): one per place a relay can send a job, built from
// @relayrunner/providers so they say what the dashboard says. The header, footer and llms.txt link
// them from this list.
import {
  BASE_BOOK,
  BILLING_PROVIDERS,
  HOSTED_PROVIDER_IDS,
  isBillingProvider,
  priceAt,
  PROVIDERS,
  rateName,
  ratePrices,
  rateText,
  type BillingProviderInfo,
  type ProviderId,
} from "@relayrunner/providers";

export const INTEGRATION_IDS = [
  ...HOSTED_PROVIDER_IDS,
  "github",
] as const satisfies readonly ProviderId[];

export type IntegrationId = (typeof INTEGRATION_IDS)[number];

export const integrationPath = (id: IntegrationId) => `/integrations/${id}`;

// The first line under each page's headline: who runs the job and where.
const INTROS: Record<IntegrationId, string> = {
  blacksmith:
    "Blacksmith runs GitHub Actions jobs on its own machines, under your Blacksmith account.",
  depot: "Depot runs GitHub Actions jobs on its own machines, under your Depot account.",
  namespace:
    "Namespace runs GitHub Actions jobs on runners sized by profile, under your Namespace account.",
  warpbuild:
    "WarpBuild runs GitHub Actions jobs on its own machines, under your WarpBuild account.",
  ubicloud: "Ubicloud runs GitHub Actions jobs on its own machines, under your Ubicloud account.",
  boat: "Boat runs each GitHub Actions job in a fresh Linux VM, under your Boat account.",
  "runs-on": "RunsOn starts a runner for each job in your own AWS account.",
  starsling:
    "StarSling runs GitHub Actions jobs on its own machines, under your StarSling account.",
  monkci: "Monk CI runs GitHub Actions jobs on its own machines, under your Monk CI account.",
  runloft: "Runloft runs GitHub Actions jobs on its own machines, under your Runloft account.",
  latchkey: "Latchkey runs GitHub Actions jobs on its own machines, under your Latchkey account.",
  berrybox: "BerryBox runs GitHub Actions jobs on its own machines, under your BerryBox account.",
  celesto: "Celesto runs GitHub Actions jobs on its own machines, under your Celesto account.",
  instabox: "InstaBox runs GitHub Actions jobs on its own machines, under your InstaBox account.",
  lizard:
    "Lizard runs each GitHub Actions job in its own Firecracker VM, under your Lizard account.",
  groundbox:
    "Groundbox runs each GitHub Actions job in a fresh single-use VM, under your Groundbox account.",
  checklane:
    "Checklane runs each GitHub Actions job in a fresh VM on its own bare-metal servers, under your Checklane account.",
  avrea:
    "Avrea runs each GitHub Actions job in a fresh VM on dedicated hardware, on Linux, Windows or macOS, under your Avrea account.",
  luxor:
    "Luxor runs each GitHub Actions job in a fresh VM on bare-metal AMD Ryzen or Apple silicon, under your Luxor account.",
  flamewill:
    "FlameWill runs each GitHub Actions job on its own fresh Arm machine with local NVMe, under your FlameWill account.",
  homemade:
    "Homemade runs each GitHub Actions job in a fresh VM that's deleted when the job ends, under your Homemade account.",
  jog: "Jog runs each GitHub Actions job in a fresh Ubuntu 24.04 VM, under your Jog account.",
  heaven:
    "Heaven runs each GitHub Actions job on a fresh Computer, deleted when the job ends, and bills only while jobs run.",
  tuist:
    "Tuist runs GitHub Actions jobs on Apple silicon Macs and Linux machines next to its build cache, with 100 free macOS minutes a month.",
  beam: "Beam runs each GitHub Actions job in a fresh Ubuntu 24.04 VM on AMD Ryzen, under your Beam account.",
  bead: "bead runs each GitHub Actions job in a fresh VM that's deleted when the job ends, under your bead organization.",
  quietrobot:
    "Quiet Robot runs each GitHub Actions job in a fresh microVM that's destroyed when the job ends, under your Quiet Robot account.",
  zipline:
    "Zipline runs GitHub Actions jobs on Linux machines from 2 to 64 vCPU, with 12,000 free vCPU-minutes a month.",
  house:
    "House runs each GitHub Actions job in a fresh Linux VM that's deleted when the job ends, under your House account.",
  github: "GitHub-hosted runners work in every repository with nothing to set up.",
};

// Where a provider works differently from the rest, in its own words on its page.
interface Quirks {
  /** Shown under its list prices. */
  priceNote?: string;
  /** The answer to "Do public repos run on it?", when it isn't "yes". */
  publicRepos?: string;
  /** Questions only this provider raises. */
  faqs?: { q: string; a: string }[];
}

/** A question for the runner clouds that only take jobs from GitHub organizations. */
const orgsOnly = (name: string) => ({
  q: `Can I use ${name} with a personal GitHub account?`,
  a: `No. ${name} only runs jobs for repositories owned by a GitHub organization. Jobs from a personal account's repos go to the next runner in your order.`,
});

const QUIRKS: Partial<Record<IntegrationId, Quirks>> = {
  starsling: { faqs: [orgsOnly("StarSling")] },
  monkci: { faqs: [orgsOnly("Monk CI")] },
  latchkey: { faqs: [orgsOnly("Latchkey")] },
  lizard: {
    faqs: [
      orgsOnly("Lizard"),
      {
        q: "What does Lizard's trial run?",
        a: "The 7-day trial includes $5 of usage and runs one small job at a time; medium and large start after your first payment. On Pro, usage past the plan's included amount is billed as you go, and jobs past its 40 vCPU at once (20 small) wait in Lizard's queue.",
      },
    ],
  },
  groundbox: {
    faqs: [
      {
        q: "What size does the groundbox label get?",
        a: "A job on the bare groundbox label gets a size Groundbox picks from the job's earlier runs, from 2 to 16 vCPU. A job with no history starts at 4 vCPU, and the default most is 8. It's billed at the size it ran at, so the dashboard can't price it from the label. To pin a size, use a label such as groundbox-4vcpu.",
      },
      {
        q: "What are Groundbox's flex runners?",
        a: "groundbox-flex and groundbox-flex-2vcpu through -16vcpu are the same sizes at half price. They only run in Groundbox's spare room, so a job on one may wait before it starts.",
      },
      {
        q: "Does Groundbox run Linux arm64 jobs?",
        a: "Yes: runs-on groundbox-2vcpu-arm, -4vcpu-arm, -8vcpu-arm or -16vcpu-arm (bare groundbox-arm is 4 vCPU) gets a fresh Ubuntu 24.04 arm64 VM per job on Google Axion, with 4 GB of memory a vCPU. It's billed per second.",
      },
      {
        q: "Does Groundbox run Windows jobs?",
        a: "Yes: runs-on groundbox-windows-2vcpu, -4vcpu, -8vcpu or -16vcpu (bare groundbox-windows is 4 vCPU) gets a fresh Windows Server 2025 Datacenter VM per job, with 4 GB of memory a vCPU. It's billed per second, and boot time isn't billed. On the free plan a Windows minute uses free minutes at 2x its size.",
      },
      {
        q: "Does Groundbox run macOS jobs?",
        a: "Yes: runs-on groundbox-macos gets a fresh macOS VM per job, 12 vCPU on Apple silicon M6 with 12 GB of memory, macOS 26 Tahoe and Xcode 27.2. It's billed per second. On the free plan a macOS minute uses 15 free minutes.",
      },
    ],
  },
  avrea: {
    faqs: [
      {
        q: "What does Avrea cost?",
        a: "Avrea has no subscription. Each month comes with $12 of credit, and usage past it is billed per second at list prices. The -4-vcpu-8gb and -8-vcpu-16gb sizes have half the memory for less.",
      },
      {
        q: "Which Ubuntu does RelayRunner ask Avrea for?",
        a: "24.04. Avrea's avrea-ubuntu-latest labels are moving to Ubuntu 26.04 one organization at a time, so RelayRunner's auto sizes pin avrea-ubuntu-24.04-<n>-vcpu, the same Ubuntu 24.04 every provider's auto size runs. Your own labels go through as you write them.",
      },
    ],
  },
  luxor: {
    faqs: [
      {
        q: "Do I need a paid Luxor plan?",
        a: "No. The Starter plan is free and comes with $100 of credit once you add a card. It runs up to 5 jobs at once and machines up to 4 vCPU and 8 GB, so RelayRunner's auto sizes stop at 4 vCPU. Team is $250 a month ($200 billed yearly) with $100 of credit a month, 100 jobs at once and up to 16 vCPU. Past the credit, usage is billed at list prices.",
      },
      {
        q: "Do my old Tenki labels still work?",
        a: "Yes. Luxor was called Tenki, and labels that start with tenki- keep running there. RelayRunner counts them as Luxor's.",
      },
    ],
  },
  flamewill: {
    faqs: [
      orgsOnly("FlameWill"),
      {
        q: "Is there a free tier?",
        a: "No. FlameWill has no subscription, but an organization only runs jobs once it has prepaid credit, from $10, which never expires. Jobs are billed per minute of their steps.",
      },
      {
        q: "Can FlameWill run x64 jobs?",
        a: "Not yet. Every FlameWill machine is Linux Arm (ARM64), so the Router only sends it jobs that ask for Arm. An x64-only binary or Docker image won't run there.",
      },
    ],
  },
  homemade: {
    faqs: [
      orgsOnly("Homemade"),
      {
        q: "Does the free plan work for CI?",
        a: "For small jobs. Hobby is free with 25 VM-hours a month, but it runs one VM at a time and only the nano and tiny (2 vCPU) sizes, so RelayRunner's auto sizes stop at tiny. Pro is $20 a month with $20 of usage included, every size up to 16 vCPU and no cap on VMs at once.",
      },
      {
        q: "What's on a Homemade runner?",
        a: "Ubuntu 24.04 with Docker, git and the basics. Unlike GitHub's image, Node, Python and Go aren't preinstalled, so add actions/setup-node and the like to jobs that need them.",
      },
    ],
  },
  heaven: {
    faqs: [
      {
        q: "How does Heaven bill runners?",
        a: "Per job, while it runs. Each job runs in a pool Heaven makes for it and deletes when the job ends, at $0.04 an hour per 2 vCPU and 8 GB, billed per second with a minute at least. Your balance must hold an hour of a job's price when it starts. You can also keep a pool of your own with runners waiting, so jobs start in about a second, and pay for that pool whether jobs run or not.",
      },
      {
        q: "How do I set Heaven up?",
        a: "Run heaven runner connect with your GitHub organization and have an owner approve the link it shows, which installs the Heaven Runners GitHub App. For a personal account, connect GitHub to Heaven, install the Heaven GitHub App on your repos, and run heaven runner connect with your username. Add funds first if the $5 welcome credit runs low.",
      },
      {
        q: "What's on a Heaven runner?",
        a: "Ubuntu 24.04 on x64 with Docker, in four sizes: 2, 4, 8 or 16 vCPU with 4 GB of memory and 50 GB of disk a vCPU. There's one image, and a job can run for 6 hours.",
      },
    ],
  },
  tuist: {
    faqs: [
      {
        q: "How far do Tuist's free minutes go?",
        a: "Every plan includes 100 macOS minutes and 2,500 Linux minutes a month. Linux minutes count on a 2 vCPU · 8 GB runner such as tuist-linux, so bigger runners use them faster. On Air, the free plan, jobs stop at the free minutes and you need no card. On Pro, minutes past them cost from $0.05 on macOS and $0.001 on Linux.",
      },
      {
        q: "How do I set Tuist up?",
        a: "Create an organization at tuist.dev, install the Tuist GitHub App from its Integrations tab on your GitHub organization, and connect a Tuist project to the repository. Tuist runs jobs only from repos that belong to a GitHub organization.",
      },
      {
        q: "Which runners does Tuist have?",
        a: "Every account starts with two profiles: tuist-macos, 8 vCPU and 24 GB on an M5 Pro with Xcode picked on the profile, and tuist-linux, 2 vCPU and 8 GB on Ubuntu 24.04 x64. Other sizes and Xcode versions are profiles you make, each with its own tuist-<name> label. RelayRunner prices only the two defaults, at their default sizes.",
      },
    ],
  },
  beam: {
    faqs: [
      {
        q: "Is there a free tier?",
        a: "No. Beam's Developer plan is $20 a month and includes $20 of usage, which is about 6,600 minutes on a 2 vCPU runner. The included usage covers everything you run on Beam and expires each month. Credit you buy on top doesn't expire.",
      },
      {
        q: "How many jobs can Beam run at once?",
        a: "The Developer plan runs up to 30 vCPUs at once, so seven 4 vCPU jobs, and Team runs up to 1,000. Everything running in your Beam workspace counts toward that. A workspace also runs up to 100 runners at once by default. Past a limit, or with no credit left, Beam leaves new jobs queued.",
      },
      {
        q: "Which runners does Beam have?",
        a: "Linux x64 only, on Ubuntu 24.04 with Docker: 2, 4, 8, 16 or 32 vCPU, with 4 GB of memory a vCPU and 50 GB of disk. Labels look like beam-4vcpu-ubuntu-2404.",
      },
    ],
  },
  checklane: {
    faqs: [
      {
        q: "How far do Checklane's free minutes go?",
        a: "Checklane gives 3,000 free minutes a month, counted on a 2 vCPU machine, so they're 1,500 minutes on 4 vCPU and 750 on 8. They reset on the 1st (UTC) and need no card. Past them, jobs run on credit you buy up front. With neither left, Checklane leaves new jobs queued until you buy credit.",
      },
      {
        q: "Which runners does Checklane have?",
        a: "Linux x64 only, on Ubuntu 26.04 by default: checklane-2vcpu, -4vcpu, -8vcpu and -16vcpu, with 4 GB of memory a vCPU, priced per vCPU. Add -ubuntu-2404 for Ubuntu 24.04, which RelayRunner's auto sizes always do, like every other provider's. A bare checklane label is your organization's default size in Checklane, 4 vCPU until you change it, so RelayRunner always asks for a size. An organization runs up to 64 vCPUs at once, and jobs past that wait in Checklane's queue.",
      },
    ],
  },
  runloft: {
    faqs: [
      {
        q: "Which runners does Runloft have?",
        a: "Linux x64 with 2 or 4 vCPU. Runloft lists prices for larger sizes, Arm, Windows and macOS, but doesn't run them yet.",
      },
    ],
  },
  instabox: {
    faqs: [
      {
        q: "Which runners does InstaBox's free plan run?",
        a: "Only instabox-medium (4 vCPU). Other sizes need a paid plan, and InstaBox leaves jobs for them queued until you have one.",
      },
      {
        q: "Does InstaBox run macOS jobs?",
        a: "Yes, on M6 Macs on every paid plan: instabox-macos (6 vCPU, 8 GB) at $0.04 a minute and instabox-macos-large (a whole Mac, 12 vCPU, 16 GB) at $0.08, billed per second with no minimum. The Free plan refuses macOS jobs and leaves them queued.",
      },
    ],
  },
  jog: {
    priceNote:
      "Jog Max runs the same sizes on faster AMD Zen 5 CPUs at twice the price. The Router's auto sizes use plain Jog, and you can ask for a jog-max label yourself.",
    publicRepos:
      "Not through RelayRunner. Jog refuses a public repo's runs from people without write access, such as fork pull requests, and doesn't hand them back to GitHub, so the Router sends public repos' jobs to the next runner in your order.",
    faqs: [
      {
        q: "How far do Jog's free minutes go?",
        a: "Jog gives 5,000 free minutes a month while your account has credit loaded, counted on a 2 vCPU machine, so they're 2,500 minutes on 4 vCPU and 1,250 on 8. Jog Max uses them twice as fast. Past them, jobs run on prepaid credit, and a job that starts with no credit left fails with a Jog check that says why.",
      },
      {
        q: "Which runners does Jog have?",
        a: "Linux x64 only, on Ubuntu 24.04: jog-2vcpu, -4vcpu, -8vcpu, -16vcpu and -32vcpu, with 4 GB of memory a vCPU. Jog has no macOS, Windows, Arm or GPU runners, and its image leaves out a few of GitHub's tools, such as the Android SDK, Swift and Chromium.",
      },
      {
        q: "Can I use Jog with a personal GitHub account?",
        a: "Yes. Personal accounts start right away. A new organization may wait on Jog's waitlist before its jobs run, and those jobs stay queued until it's let in.",
      },
    ],
  },
  bead: {
    priceNote:
      "One price per vCPU-minute at every size, with memory and disk included, billed per second from prepaid credit. A job starts once the organization's credit covers its full time limit.",
    publicRepos:
      "Yes, except pull requests from forks: bead never runs those and doesn't hand them back to GitHub, so the Router sends public repos' jobs to the next runner in your order.",
    faqs: [
      {
        q: "Which runners does bead have?",
        a: "Linux x64 only, with 2 GB of memory a vCPU: bead-small (2 vCPU), bead (4), bead-large (8) and bead-xlarge (16). The image is Debian with Node.js, Python, Rust, git and build tools, plus Docker with Buildx and Compose, and steps can use sudo.",
      },
    ],
  },
  quietrobot: {
    priceNote:
      "List prices, billed per second. Quiet Robot's $20 Pro plan takes 25% off Eco runners and 11% off Performance runners. Ultra costs the same on every plan, and when no Ultra machine is free the job runs on Performance at Performance's price.",
    faqs: [
      {
        q: "Is there a free tier?",
        a: "New Quiet Robot accounts get $1 of usage once, with no card, for one job at a time and up to 2 hours a day. That's about 500 minutes on the 2 vCPU Eco runner. After that you add a card and pay for what runs, with no monthly fee.",
      },
      {
        q: "Which runners does Quiet Robot have?",
        a: "Linux x64 only. Eco and Performance come in 2, 4 and 8 vCPU, such as quietrobot-4cpu and quietrobot-performance-4cpu, and quietrobot-ultra is 4 vCPU. They run Ubuntu 26.04 with Docker. For Ubuntu 24.04, use a quietrobot-full label, such as quietrobot-full-4cpu. For jobs that start virtual machines, such as the Android emulator, use quietrobot-kvm, which needs a card on file.",
      },
    ],
  },
  zipline: {
    priceNote:
      "One price per vCPU-minute at every size, billed by the millisecond with no minimum.",
    publicRepos:
      "Yes, once your organization allows public repositories in its Default runner group. Until then GitHub leaves their jobs queued.",
    faqs: [
      {
        q: "How far do Zipline's free minutes go?",
        a: "Zipline gives 12,000 free vCPU-minutes a month, which are 6,000 minutes on 2 vCPU, 3,000 on 4 and 1,500 on 8. They need no card. Once they're used, new jobs wait until your organization adds one.",
      },
      {
        q: "Which runners does Zipline have?",
        a: "Linux x64 only: zipline-2vcpu, then 4, 8, 16, 24, 28, 32, 48 and 64 vCPU, with 4 GB of memory a vCPU. They run Ubuntu 24.04. Add -ubuntu-2204 or -ubuntu-2604 after the size for another version. A bare zipline label is the 2 vCPU size.",
      },
      {
        q: "Can I use Zipline with a personal GitHub account?",
        a: "Not yet. Zipline's runners only take jobs from organizations' repositories, so the Router sends a personal account's jobs to the next runner in your order.",
      },
    ],
  },
  house: {
    priceNote:
      "Billed by the second. CI needs House's $20 plan or higher, and the plan's price comes back as credit. The 8 vCPU runner needs the $100 plan and the 16 vCPU runner the $250 plan.",
    publicRepos:
      "No. House leaves public repositories' jobs waiting unless you turn them on there, so the Router sends a public repo's jobs to the next runner in your order.",
    faqs: [
      {
        q: "Does House's free trial include CI?",
        a: "No. House CI starts with a paid plan. During the 7-day trial you can end it early and pay to use CI right away.",
      },
      {
        q: "Which runners does House have?",
        a: "Linux x64 only, on Ubuntu 24.04 with Docker: house-small (2 vCPU), house (4 vCPU), house-large (8 vCPU) and house-xlarge (16 vCPU), with 2 GB of memory a vCPU. For macOS, Windows or Arm, put another runner after House in your order.",
      },
    ],
  },
  berrybox: {
    publicRepos:
      "No. BerryBox only runs jobs from private repositories, so a public repo's jobs go to the next runner in your order.",
    faqs: [orgsOnly("BerryBox")],
  },
  boat: {
    priceNote: "CI needs Boat's $20 plan or higher, which comes back as VM time.",
    publicRepos:
      "Not by default. Boat refuses jobs from public repos until you allow them with boat ci public, and then runs only the people you list.",
    faqs: [
      {
        q: "Do CI jobs count toward Boat's start limits?",
        a: "No. They only count toward the sandboxes your plan runs at once, 100 on the $20 plan. Past that, a job waits until another one ends.",
      },
      {
        q: "Which runners does Boat have?",
        a: "Linux x64 only, on Ubuntu 24.04: boat-small (2 vCPU), boat (4 vCPU), boat-large (8 vCPU) and boat-xlarge (16 vCPU, on the $100 plan and up). For macOS, Windows or Arm, put another runner after Boat in your order.",
      },
    ],
  },
};

export interface Integration {
  id: IntegrationId;
  name: string;
  summary: string;
  intro: string;
  labels: string;
  example: string;
  setup: string;
  docsUrl?: string;
  dashboardUrl?: string;
  /** Each rate's list price on the day the site was built, such as { name: "Linux", price: "$0.004/min per vCPU" }. */
  prices: { name: string; price: string }[];
  /** How to connect its billing, for the providers whose real spend the dashboard can read. */
  billing?: BillingProviderInfo;
  quirks: Quirks;
}

export function integration(id: IntegrationId): Integration {
  const { name, summary, labels, example, setup, docsUrl, dashboardUrl } = PROVIDERS[id];
  const prices = ratePrices(BASE_BOOK, id).flatMap(({ rate, per, history }) => {
    // The price on the day the site was built; a dated row that hasn't started isn't shown.
    const today = priceAt(history);
    if (!today) return [];
    const price = rateText(today.usd);
    return [{ name: rateName(rate), price: per === "vcpu" ? `${price} per vCPU` : price }];
  });
  return {
    id,
    name,
    summary,
    intro: INTROS[id],
    labels,
    example: example!,
    setup: setup!,
    docsUrl,
    dashboardUrl,
    prices,
    billing: isBillingProvider(id) ? BILLING_PROVIDERS[id] : undefined,
    quirks: QUIRKS[id] ?? {},
  };
}

export const INTEGRATIONS = INTEGRATION_IDS.map(integration);

/** Where people suggest a provider we don't support yet: a GitHub issue, or email. */
export const SUGGEST_ISSUE_URL =
  "https://github.com/relayrunner/relayrunner/issues/new?title=Integration%20request%3A%20";
export const SUGGEST_EMAIL = "mailto:feedback@relayrunner.dev?subject=Integration%20request";
