// List prices for hosted runners, in USD, read from each service's public price page. They are
// estimates: RelayRunner never sees the bill, so plan allowances, credits and discounts are left
// out.
//
// Code says how prices are shaped: which rates a provider has and how a runner label turns into
// one (a size times a per-vCPU rate, say). The numbers are dated price rows. The rows below are
// the base list; the API adds rows operators record in D1 on top, so a price change needs no
// deploy. A change is a new row from the day it took effect, and old rows stay, so a job is always
// priced at what a minute cost on the day it ran.
import type { ProviderId } from "./index.ts";

/** When the base prices below were last checked against the services' pages. */
export const PRICES_CHECKED = "2026-11-11";

/** The systems runners come in, for comparing runners across providers. */
export type RunnerPlatform = "linux" | "arm" | "windows" | "windows-arm" | "macos";

/** A GitHub larger runner: what it's called, its billing SKU, size and list price. */
export interface GitHubLargerRunner {
  rate: string;
  sku: string;
  name: string;
  platform: RunnerPlatform | "gpu";
  size: RunnerSize;
  usd: number;
}

// Linux and Windows larger runners: 4 GB a core.
const coreLadder = (os: "linux" | "windows", arm: boolean, prices: [number, number][]) =>
  prices.map(([cores, usd]): GitHubLargerRunner => ({
    rate: `${os}${arm ? "-arm" : ""}-${cores}-core`,
    sku: `${os}_${cores}_core${arm ? "_arm" : ""}`,
    name: `${os === "linux" ? "Linux" : "Windows"}${arm ? " Arm" : ""} ${cores}-core`,
    platform: os === "linux" ? (arm ? "arm" : "linux") : arm ? "windows-arm" : "windows",
    size: { vcpus: cores, memoryGb: cores * 4 },
    usd,
  }));

/**
 * GitHub's larger runners, for Team and Enterprise plans. Each is named by the org that makes it, so
 * jobs can't be matched to one by label; they price the catalog on the GitHub provider page.
 * https://docs.github.com/en/billing/reference/actions-runner-pricing (checked 2026-11-20)
 */
export const GITHUB_LARGER: GitHubLargerRunner[] = [
  // 2-core larger runners. Their rates are named apart from the standard 2-core runners', which
  // share these SKUs' names but not always their prices (Windows Arm is $0.010 standard).
  {
    rate: "linux-2-core-advanced",
    sku: "linux_2_core_advanced",
    name: "Linux Advanced 2-core",
    platform: "linux",
    size: { vcpus: 2, memoryGb: 8 },
    usd: 0.006,
  },
  {
    rate: "linux-arm-2-core-larger",
    sku: "linux_2_core_arm",
    name: "Linux Arm 2-core",
    platform: "arm",
    size: { vcpus: 2, memoryGb: 8 },
    usd: 0.005,
  },
  {
    rate: "windows-arm-2-core-larger",
    sku: "windows_2_core_arm",
    name: "Windows Arm 2-core",
    platform: "windows-arm",
    size: { vcpus: 2, memoryGb: 8 },
    usd: 0.008,
  },
  ...coreLadder("linux", false, [
    [4, 0.012],
    [8, 0.022],
    [16, 0.042],
    [32, 0.082],
    [64, 0.162],
    [96, 0.252],
  ]),
  ...coreLadder("linux", true, [
    [4, 0.008],
    [8, 0.014],
    [16, 0.026],
    [32, 0.05],
    [64, 0.098],
  ]),
  ...coreLadder("windows", false, [
    [4, 0.022],
    [8, 0.042],
    [16, 0.082],
    [32, 0.162],
    [64, 0.322],
    [96, 0.552],
  ]),
  ...coreLadder("windows", true, [
    [4, 0.014],
    [8, 0.026],
    [16, 0.05],
    [32, 0.098],
    [64, 0.194],
  ]),
  {
    rate: "macos-xl",
    sku: "macos_xl",
    name: "macOS M2 Pro",
    platform: "macos",
    size: { vcpus: 5, memoryGb: 14 },
    usd: 0.102,
  },
  {
    rate: "macos-l",
    sku: "macos_l",
    name: "macOS 12-core",
    platform: "macos",
    size: { vcpus: 12, memoryGb: 30 },
    usd: 0.077,
  },
  {
    rate: "linux-4-core-gpu",
    sku: "linux_4_core_gpu",
    name: "Linux GPU 4-core",
    platform: "gpu",
    size: { vcpus: 4, memoryGb: 28 },
    usd: 0.052,
  },
  {
    rate: "windows-4-core-gpu",
    sku: "windows_4_core_gpu",
    name: "Windows GPU 4-core",
    platform: "gpu",
    size: { vcpus: 4, memoryGb: 28 },
    usd: 0.102,
  },
];

// Jog's sizes, and its two tiers: Jog and the faster, pricier Jog Max.
const JOG_SIZES = [2, 4, 8, 16, 32] as const;
const JOG_TIERS = ["jog", "jog-max"] as const;

/** A provider's rates, and what one minute of each is per. */
export const RATES = {
  blacksmith: { linux: "vcpu", arm: "vcpu", windows: "vcpu", macos: "vcpu" },
  depot: { linux: "vcpu", arm: "vcpu", windows: "vcpu", macos: "vcpu" },
  // Arm "xfast" is per vCPU; x64 xfast is per runner, since its sizes aren't priced per vCPU.
  warpbuild: {
    linux: "vcpu",
    arm: "vcpu",
    xfast: "vcpu",
    "xfast-x64-2x": "runner",
    "xfast-x64-4x": "runner",
    "xfast-x64-8x": "runner",
    "xfast-x64-16x": "runner",
    windows: "vcpu",
    macos: "vcpu",
  },
  ubicloud: { standard: "vcpu", premium: "vcpu" },
  // Per unit minute, which is a vCPU minute on Namespace's standard shapes (2 GB a vCPU); see
  // namespaceUnits for the others.
  namespace: { linux: "vcpu", arm: "vcpu", windows: "vcpu", macos: "vcpu" },
  // Per runner, by label: boat-xlarge costs more per vCPU than the other sizes.
  boat: { "boat-small": "runner", boat: "runner", "boat-large": "runner", "boat-xlarge": "runner" },
  // Runner clouds added 2026-11-17.
  starsling: { linux: "vcpu" },
  monkci: { linux: "vcpu" },
  runloft: { linux: "vcpu", arm: "vcpu", windows: "vcpu", macos: "runner" },
  berrybox: { linux: "vcpu", memory: "vcpu" },
  // Per runner, by size name: their labels name a size, not a vCPU count.
  latchkey: {
    "latchkey-small": "runner",
    "latchkey-medium": "runner",
    "latchkey-large": "runner",
    "latchkey-xlarge": "runner",
  },
  celesto: {
    "celesto-micro": "runner",
    "celesto-small": "runner",
    "celesto-standard": "runner",
    "celesto-memory": "runner",
    "celesto-large": "runner",
    "celesto-xl": "runner",
  },
  instabox: {
    "instabox-small": "runner",
    "instabox-medium": "runner",
    "instabox-large": "runner",
    "instabox-xlarge": "runner",
    "instabox-2xlarge": "runner",
    "instabox-macos": "runner",
    "instabox-macos-large": "runner",
  },
  lizard: {
    "lizard-small": "runner",
    "lizard-medium": "runner",
    "lizard-large": "runner",
    "lizard-big": "runner",
  },
  groundbox: {
    "groundbox-2vcpu": "runner",
    "groundbox-4vcpu": "runner",
    "groundbox-8vcpu": "runner",
    "groundbox-16vcpu": "runner",
    "groundbox-flex-2vcpu": "runner",
    "groundbox-flex-4vcpu": "runner",
    "groundbox-flex-8vcpu": "runner",
    "groundbox-flex-16vcpu": "runner",
    macos: "runner",
    "macos-6vcpu": "runner",
    "groundbox-windows-2vcpu": "runner",
    "groundbox-windows-4vcpu": "runner",
    "groundbox-windows-8vcpu": "runner",
    "groundbox-windows-16vcpu": "runner",
    "groundbox-2vcpu-arm": "runner",
    "groundbox-4vcpu-arm": "runner",
    "groundbox-8vcpu-arm": "runner",
    "groundbox-16vcpu-arm": "runner",
  },
  checklane: { linux: "vcpu" },
  // Per runner, by the rate id the mock's Provider API answers with (relayrunner/mock-provider).
  mock: { "mock-2vcpu-linux": "runner", "mock-4vcpu-linux": "runner" },
  // Avrea's half-memory sizes (-4-vcpu-8gb, -8-vcpu-16gb) cost less per vCPU than the 4 GB-a-vCPU
  // ones, so they have rates of their own.
  avrea: {
    linux: "vcpu",
    "linux-half-memory": "vcpu",
    arm: "vcpu",
    "arm-half-memory": "vcpu",
    windows: "vcpu",
    macos: "vcpu",
  },
  // macOS comes in two sizes, Half and Full, priced per runner.
  luxor: { linux: "vcpu", "macos-half": "runner", "macos-full": "runner" },
  // Per runner: FlameWill's sizes aren't priced per vCPU.
  flamewill: {
    "flamewill-2vcpu": "runner",
    "flamewill-4vcpu": "runner",
    "flamewill-8vcpu": "runner",
    "flamewill-16vcpu": "runner",
  },
  homemade: {
    "homemade-nano": "runner",
    "homemade-tiny": "runner",
    "homemade-small": "runner",
    "homemade-medium": "runner",
    "homemade-large": "runner",
  },
  // Per runner: Jog's 8, 16 and 32 vCPU sizes cost less per vCPU than 2 and 4. Jog Max is the
  // same sizes on faster CPUs at twice the price.
  jog: Object.fromEntries(
    JOG_TIERS.flatMap((tier) => JOG_SIZES.map((n) => [`${tier}-${n}vcpu`, "runner"])),
  ) as Record<`${(typeof JOG_TIERS)[number]}-${(typeof JOG_SIZES)[number]}vcpu`, "runner">,
  // Per runner, as Heaven's price file lists them.
  heaven: {
    "heaven-2vcpu": "runner",
    "heaven-4vcpu": "runner",
    "heaven-8vcpu": "runner",
    "heaven-16vcpu": "runner",
  },
  // Per runner, for the two profiles every Tuist account starts with. A profile of the account's
  // own (tuist-<name>) can be any size, so it isn't priced.
  tuist: { "tuist-linux": "runner", "tuist-macos": "runner" },
  bead: { linux: "vcpu" },
  github: {
    "linux-1-core": "runner",
    "linux-2-core": "runner",
    "linux-arm-2-core": "runner",
    "windows-2-core": "runner",
    "windows-arm-2-core": "runner",
    macos: "runner",
    ...Object.fromEntries(GITHUB_LARGER.map(({ rate }) => [rate, "runner" as const])),
  },
} as const satisfies Partial<Record<ProviderId, Record<string, "vcpu" | "runner">>>;

export type PricedProvider = keyof typeof RATES;

/** GitHub's standard hosted runners, the ones jobs name by a fixed label. */
export type GitHubRunner =
  | "linux-1-core"
  | "linux-2-core"
  | "linux-arm-2-core"
  | "windows-2-core"
  | "windows-arm-2-core"
  | "macos";

/**
 * The `runs-on` label GitHub's docs give each standard runner, the name people know it by. Where
 * one runner has several labels (`ubuntu-latest`, `ubuntu-24.04`), this is the first one listed.
 * macOS has none: one rate covers several images (`macos-latest`, `macos-15-intel`), so it stays
 * "macOS". https://docs.github.com/en/actions/reference/runners/github-hosted-runners
 */
export const GITHUB_LABELS: Record<Exclude<GitHubRunner, "macos">, string> = {
  "linux-1-core": "ubuntu-slim",
  "linux-2-core": "ubuntu-latest",
  "linux-arm-2-core": "ubuntu-24.04-arm",
  "windows-2-core": "windows-latest",
  "windows-arm-2-core": "windows-11-arm",
};

/** The one rate a provider operators added has: a minute of any of its runners. */
export const ADDED_RATE = "runner";

/**
 * Whether a provider has this rate: one RATES lists, or the per-runner rate of a provider RATES
 * doesn't price (the admin only records that one for providers operators added).
 */
export const isRate = (provider: string, rate: string) => rateUnit(provider, rate) !== null;

/** What a minute of a rate is per: one vCPU or the whole runner. Null for a rate it doesn't have. */
export function rateUnit(provider: string, rate: string): "vcpu" | "runner" | null {
  if (!Object.hasOwn(RATES, provider)) return rate === ADDED_RATE ? "runner" : null;
  const rates: Record<string, "vcpu" | "runner"> = RATES[provider as PricedProvider];
  return Object.hasOwn(rates, rate) ? rates[rate]! : null;
}

/**
 * USD for a minute of one rate (per vCPU or per runner, as RATES says), from `from` (a UTC day,
 * YYYY-MM-DD) until the same rate's next row. A rate's first row also covers anything earlier,
 * since it's the oldest price we know.
 */
export interface PriceRow {
  /** A provider in RATES, or one operators added (base rows are all in RATES). */
  provider: string;
  rate: string;
  usd: number;
  from: string;
  /** Set on rows operators recorded (the API's provider_price); base rows have none. */
  id?: string;
  source?: string | null;
  createdBy?: string;
}

const vcpu = (perRunner: number, vcpus: number) => perRunner / vcpus;

export const BASE_PRICES: PriceRow[] = [
  // Blacksmith: $0.004 x64, $0.0025 Arm, $0.008 Windows per 2 vCPU, $0.08 per 6 vCPU macOS.
  // https://www.blacksmith.sh/pricing
  { provider: "blacksmith", rate: "linux", usd: vcpu(0.004, 2), from: "2026-11-11" },
  { provider: "blacksmith", rate: "arm", usd: vcpu(0.0025, 2), from: "2026-11-11" },
  { provider: "blacksmith", rate: "windows", usd: vcpu(0.008, 2), from: "2026-11-11" },
  { provider: "blacksmith", rate: "macos", usd: vcpu(0.08, 6), from: "2026-11-11" },
  // Depot: $0.006 per 2 vCPU on Linux (x64 and Arm), $0.008 on Windows, $0.08 per 8 vCPU macOS.
  // https://depot.dev/docs/github-actions/runner-types.md
  { provider: "depot", rate: "linux", usd: vcpu(0.006, 2), from: "2026-11-11" },
  { provider: "depot", rate: "arm", usd: vcpu(0.006, 2), from: "2026-11-11" },
  { provider: "depot", rate: "windows", usd: vcpu(0.008, 2), from: "2026-11-11" },
  { provider: "depot", rate: "macos", usd: vcpu(0.08, 8), from: "2026-11-11" },
  // WarpBuild: $0.004 x64, $0.003 Arm per 2 vCPU, $0.016 per 4 vCPU Windows, $0.08 per 6 vCPU
  // macOS. https://www.warpbuild.com/pricing.json
  { provider: "warpbuild", rate: "linux", usd: vcpu(0.004, 2), from: "2026-11-11" },
  { provider: "warpbuild", rate: "arm", usd: vcpu(0.003, 2), from: "2026-11-11" },
  // WarpBuild's "xfast" Arm runners (Linux on Apple Silicon), such as
  // warp-ubuntu-2604-arm64-6x-xfast: $0.08 per 6 vCPU.
  { provider: "warpbuild", rate: "xfast", usd: vcpu(0.08, 6), from: "2026-11-27" },
  // x64 "xfast" runners, such as warp-ubuntu-latest-x64-4x-xfast (8 vCPU): $0.012 a minute.
  { provider: "warpbuild", rate: "xfast-x64-2x", usd: 0.006, from: "2026-11-27" },
  { provider: "warpbuild", rate: "xfast-x64-4x", usd: 0.012, from: "2026-11-27" },
  { provider: "warpbuild", rate: "xfast-x64-8x", usd: 0.024, from: "2026-11-27" },
  { provider: "warpbuild", rate: "xfast-x64-16x", usd: 0.048, from: "2026-11-27" },
  { provider: "warpbuild", rate: "windows", usd: vcpu(0.016, 4), from: "2026-11-11" },
  { provider: "warpbuild", rate: "macos", usd: vcpu(0.08, 6), from: "2026-11-11" },
  // Ubicloud, x64 and Arm alike, from the dated rates its billing reads:
  // https://github.com/ubicloud/ubicloud/blob/main/config/billing_rates/github.yml
  { provider: "ubicloud", rate: "standard", usd: vcpu(0.0008, 2), from: "2023-01-01" },
  { provider: "ubicloud", rate: "standard", usd: vcpu(0.001, 2), from: "2026-05-01" },
  { provider: "ubicloud", rate: "standard", usd: vcpu(0.00125, 2), from: "2026-09-01" },
  { provider: "ubicloud", rate: "premium", usd: vcpu(0.0016, 2), from: "2025-05-01" },
  { provider: "ubicloud", rate: "premium", usd: vcpu(0.002, 2), from: "2026-09-01" },
  // Namespace: $0.0015 a unit minute on the pay-as-you-go plan (a third less inside a paid plan's
  // minutes), times 2 on Windows and 10 on macOS. https://namespace.so/pricing
  { provider: "namespace", rate: "linux", usd: 0.0015, from: "2026-12-16" },
  { provider: "namespace", rate: "arm", usd: 0.0015, from: "2026-12-16" },
  { provider: "namespace", rate: "windows", usd: 0.003, from: "2026-12-16" },
  { provider: "namespace", rate: "macos", usd: 0.015, from: "2026-12-16" },
  // Boat bills a `runs-on: boat` job at its CI rate per minute, not the sandbox hourly rate on its
  // pricing page: $0.00175 small, $0.0035 default, $0.007 large, $0.01944 xlarge. CI needs its $20
  // plan or higher. https://docs.boat.dev/ci#cost
  { provider: "boat", rate: "boat-small", usd: 0.00175, from: "2026-11-16" },
  { provider: "boat", rate: "boat", usd: 0.0035, from: "2026-11-16" },
  { provider: "boat", rate: "boat-large", usd: 0.007, from: "2026-11-16" },
  { provider: "boat", rate: "boat-xlarge", usd: 0.01944, from: "2026-11-16" },
  // StarSling: $0.004 per 2 vCPU, linear to 64 vCPU. https://starsling.dev/pricing
  { provider: "starsling", rate: "linux", usd: vcpu(0.004, 2), from: "2026-11-17" },
  // Monk CI: $0.002 per vCPU-minute past the plan's minutes. https://monkci.com/pricing
  { provider: "monkci", rate: "linux", usd: 0.002, from: "2026-11-17" },
  // Runloft: $0.003 per 2 vCPU x64, Arm 20% less, Windows $0.007 per 2 vCPU, macOS 15 $0.06.
  // https://runloft.dev/pricing/
  { provider: "runloft", rate: "linux", usd: vcpu(0.003, 2), from: "2026-11-17" },
  { provider: "runloft", rate: "arm", usd: vcpu(0.0024, 2), from: "2026-11-17" },
  { provider: "runloft", rate: "windows", usd: vcpu(0.007, 2), from: "2026-11-17" },
  { provider: "runloft", rate: "macos", usd: 0.06, from: "2026-11-17" },
  // BerryBox: $0.002 per 2 vCPU (4 GiB a vCPU), memory-heavy (8 GiB a vCPU) $0.003 per 2 vCPU.
  // https://docs.berrybox.io/docs/teams-and-billing/billing
  { provider: "berrybox", rate: "linux", usd: vcpu(0.002, 2), from: "2026-11-17" },
  { provider: "berrybox", rate: "memory", usd: vcpu(0.003, 2), from: "2026-11-17" },
  // Latchkey: small $0.0025, medium $0.005, large $0.01, xlarge $0.02. https://latchkey.dev/pricing
  { provider: "latchkey", rate: "latchkey-small", usd: 0.0025, from: "2026-11-17" },
  { provider: "latchkey", rate: "latchkey-medium", usd: 0.005, from: "2026-11-17" },
  { provider: "latchkey", rate: "latchkey-large", usd: 0.01, from: "2026-11-17" },
  { provider: "latchkey", rate: "latchkey-xlarge", usd: 0.02, from: "2026-11-17" },
  // Celesto, per hour: micro $0.015, small $0.02, standard $0.03, memory $0.04, large $0.08,
  // xl $0.16. https://celesto.ai/pricing
  { provider: "celesto", rate: "celesto-micro", usd: 0.015 / 60, from: "2026-11-17" },
  { provider: "celesto", rate: "celesto-small", usd: 0.02 / 60, from: "2026-11-17" },
  { provider: "celesto", rate: "celesto-standard", usd: 0.03 / 60, from: "2026-11-17" },
  { provider: "celesto", rate: "celesto-memory", usd: 0.04 / 60, from: "2026-11-17" },
  { provider: "celesto", rate: "celesto-large", usd: 0.08 / 60, from: "2026-11-17" },
  { provider: "celesto", rate: "celesto-xl", usd: 0.16 / 60, from: "2026-11-17" },
  // InstaBox: $0.004 per vCPU-hour plus $0.00225 per GiB-hour, so per hour small (2/4) $0.017,
  // medium (4/8) $0.034, large $0.068, xlarge $0.136, 2xlarge $0.272.
  // https://instabox.sh/docs/account/pricing
  { provider: "instabox", rate: "instabox-small", usd: 0.017 / 60, from: "2026-11-17" },
  { provider: "instabox", rate: "instabox-medium", usd: 0.034 / 60, from: "2026-11-17" },
  { provider: "instabox", rate: "instabox-large", usd: 0.068 / 60, from: "2026-11-17" },
  { provider: "instabox", rate: "instabox-xlarge", usd: 0.136 / 60, from: "2026-11-17" },
  { provider: "instabox", rate: "instabox-2xlarge", usd: 0.272 / 60, from: "2026-11-17" },
  // InstaBox macOS CI jobs (M6) are per minute, billed per second with no Mac lease:
  // instabox-macos (6/8) $0.04, instabox-macos-large (a whole Mac, 12/16) $0.08.
  // https://instabox.sh/docs/use-cases/ci
  { provider: "instabox", rate: "instabox-macos", usd: 0.04, from: "2026-12-08" },
  { provider: "instabox", rate: "instabox-macos-large", usd: 0.08, from: "2026-12-08" },
  // Lizard: Sandbox prices, per hour small (2/4) $0.0162, medium (4/8) $0.0324, large (8/16)
  // $0.0648. https://lizard.build/ci
  { provider: "lizard", rate: "lizard-small", usd: 0.0162 / 60, from: "2026-11-18" },
  { provider: "lizard", rate: "lizard-medium", usd: 0.0324 / 60, from: "2026-11-18" },
  { provider: "lizard", rate: "lizard-large", usd: 0.0648 / 60, from: "2026-11-18" },
  // Big (16/32) $0.1296 an hour, on paid plans only. https://lizard.build/pricing
  { provider: "lizard", rate: "lizard-big", usd: 0.1296 / 60, from: "2026-12-16" },
  // Groundbox: per minute 2vcpu (2/8) $0.003, 4vcpu (4/16) $0.006, 8vcpu (8/32) $0.011, 16vcpu
  // (16/64) $0.021. Flex runners are the same sizes at half price. https://groundbox.dev/pricing
  { provider: "groundbox", rate: "groundbox-2vcpu", usd: 0.003, from: "2026-11-21" },
  { provider: "groundbox", rate: "groundbox-4vcpu", usd: 0.006, from: "2026-11-21" },
  { provider: "groundbox", rate: "groundbox-8vcpu", usd: 0.011, from: "2026-11-21" },
  { provider: "groundbox", rate: "groundbox-16vcpu", usd: 0.021, from: "2026-11-21" },
  { provider: "groundbox", rate: "groundbox-flex-2vcpu", usd: 0.0015, from: "2026-11-21" },
  { provider: "groundbox", rate: "groundbox-flex-4vcpu", usd: 0.003, from: "2026-11-21" },
  { provider: "groundbox", rate: "groundbox-flex-8vcpu", usd: 0.0055, from: "2026-11-21" },
  { provider: "groundbox", rate: "groundbox-flex-16vcpu", usd: 0.0105, from: "2026-11-21" },
  // From December 1, 2026: 2vcpu $0.0035, 4vcpu $0.007, 8vcpu $0.013, 16vcpu $0.0245; flex half
  // that. Groundbox teams made before then keep the earlier prices until March 1, 2027.
  // https://groundbox.dev/docs/ci.md
  { provider: "groundbox", rate: "groundbox-2vcpu", usd: 0.0035, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-4vcpu", usd: 0.007, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-8vcpu", usd: 0.013, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-16vcpu", usd: 0.0245, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-flex-2vcpu", usd: 0.00175, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-flex-4vcpu", usd: 0.0035, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-flex-8vcpu", usd: 0.0065, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-flex-16vcpu", usd: 0.01225, from: "2026-12-01" },
  // Groundbox macOS: $0.05 a minute for groundbox-macos (12 vCPU M6, 12 GB), $0.025 for
  // groundbox-macos-6vcpu (6 vCPU, 7 GB). https://groundbox.dev/docs/ci/macos.md
  { provider: "groundbox", rate: "macos", usd: 0.05, from: "2026-11-22" },
  { provider: "groundbox", rate: "macos-6vcpu", usd: 0.025, from: "2026-12-16" },
  // Groundbox Windows Server 2025: per minute 2vcpu (2/8) $0.006, 4vcpu (4/16) $0.012, 8vcpu (8/32)
  // $0.022, 16vcpu (16/64) $0.042. https://groundbox.dev/windows-ci
  { provider: "groundbox", rate: "groundbox-windows-2vcpu", usd: 0.006, from: "2026-11-22" },
  { provider: "groundbox", rate: "groundbox-windows-4vcpu", usd: 0.012, from: "2026-11-22" },
  { provider: "groundbox", rate: "groundbox-windows-8vcpu", usd: 0.022, from: "2026-11-22" },
  { provider: "groundbox", rate: "groundbox-windows-16vcpu", usd: 0.042, from: "2026-11-22" },
  // From December 1, 2026: 2vcpu $0.007, 4vcpu $0.014, 8vcpu $0.026, 16vcpu $0.049 (twice Linux).
  { provider: "groundbox", rate: "groundbox-windows-2vcpu", usd: 0.007, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-windows-4vcpu", usd: 0.014, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-windows-8vcpu", usd: 0.026, from: "2026-12-01" },
  { provider: "groundbox", rate: "groundbox-windows-16vcpu", usd: 0.049, from: "2026-12-01" },
  // Groundbox Linux arm64, Ubuntu 24.04 on Google Axion: per minute 2vcpu (2/8) $0.003, 4vcpu
  // (4/16) $0.006, 8vcpu (8/32) $0.012, 16vcpu (16/64) $0.024. https://groundbox.dev/docs/ci/arm64
  { provider: "groundbox", rate: "groundbox-2vcpu-arm", usd: 0.003, from: "2026-11-30" },
  { provider: "groundbox", rate: "groundbox-4vcpu-arm", usd: 0.006, from: "2026-11-30" },
  { provider: "groundbox", rate: "groundbox-8vcpu-arm", usd: 0.012, from: "2026-11-30" },
  { provider: "groundbox", rate: "groundbox-16vcpu-arm", usd: 0.024, from: "2026-11-30" },
  // Checklane: $0.001 per vCPU-minute at every size (2, 4, 8, 16 vCPU), billed per second.
  // https://checklane.sh/docs/billing
  { provider: "checklane", rate: "linux", usd: 0.001, from: "2026-11-29" },
  // Avrea, per vCPU-minute, billed per second: Linux x64 $0.002 (4 GB a vCPU, so 4 vCPU is
  // $0.008) or $0.0015 at half the memory; Linux Arm on M5 Max $0.006 or $0.0045; Windows $0.004;
  // macOS $0.01 (8 vCPU $0.08). https://avrea.com/pricing
  { provider: "avrea", rate: "linux", usd: 0.002, from: "2026-11-29" },
  { provider: "avrea", rate: "linux-half-memory", usd: 0.0015, from: "2026-11-29" },
  { provider: "avrea", rate: "arm", usd: 0.006, from: "2026-11-29" },
  { provider: "avrea", rate: "arm-half-memory", usd: 0.0045, from: "2026-11-29" },
  { provider: "avrea", rate: "windows", usd: 0.004, from: "2026-11-29" },
  { provider: "avrea", rate: "macos", usd: 0.01, from: "2026-11-29" },
  // Luxor: $0.002 per vCPU-minute on Linux x64, $0.02 on macOS, billed per second.
  // https://luxor.ai/docs/pricing
  { provider: "luxor", rate: "linux", usd: 0.002, from: "2026-11-29" },
  // macOS Half (9 vCPU) and Full (18 vCPU), per runner. https://luxor.ai/docs/runners/sizes
  { provider: "luxor", rate: "macos-half", usd: 0.08, from: "2026-11-29" },
  { provider: "luxor", rate: "macos-full", usd: 0.16, from: "2026-11-29" },
  // FlameWill (Linux Arm): 2 vCPU $0.0009, 4 vCPU $0.0022, 8 vCPU $0.005, 16 vCPU $0.0096 a minute,
  // billed per minute. https://flamewill.com/pricing/
  { provider: "flamewill", rate: "flamewill-2vcpu", usd: 0.0009, from: "2026-11-29" },
  { provider: "flamewill", rate: "flamewill-4vcpu", usd: 0.0022, from: "2026-11-29" },
  { provider: "flamewill", rate: "flamewill-8vcpu", usd: 0.005, from: "2026-11-29" },
  { provider: "flamewill", rate: "flamewill-16vcpu", usd: 0.0096, from: "2026-11-29" },
  // Homemade, per hour: nano $0.012, tiny $0.0162, small $0.0324, medium $0.0648, large $0.18,
  // billed per second. https://docs.homemade.dev/ci-runners
  { provider: "homemade", rate: "homemade-nano", usd: 0.012 / 60, from: "2026-11-29" },
  { provider: "homemade", rate: "homemade-tiny", usd: 0.0162 / 60, from: "2026-11-29" },
  { provider: "homemade", rate: "homemade-small", usd: 0.0324 / 60, from: "2026-11-29" },
  { provider: "homemade", rate: "homemade-medium", usd: 0.0648 / 60, from: "2026-11-29" },
  { provider: "homemade", rate: "homemade-large", usd: 0.18 / 60, from: "2026-11-29" },
  // Jog: per runner, billed per second; Jog Max is twice Jog. https://usejog.com/pricing.md
  ...(
    [
      [2, 0.0012],
      [4, 0.0024],
      [8, 0.0044],
      [16, 0.0088],
      [32, 0.0176],
    ] as const
  ).flatMap(([n, usd]) => [
    { provider: "jog" as const, rate: `jog-${n}vcpu`, usd, from: "2026-12-08" },
    { provider: "jog" as const, rate: `jog-max-${n}vcpu`, usd: usd * 2, from: "2026-12-08" },
  ]),
  // Heaven's old pool service, closing 2026-12-24: $0.04 an hour per 2 vCPU while a job runs.
  // https://pools.heaven.dev/pricing
  ...([2, 4, 8, 16] as const).map((n) => ({
    provider: "heaven" as const,
    rate: `heaven-${n}vcpu`,
    usd: (0.04 * (n / 2)) / 60,
    from: "2026-12-14",
  })),
  // Heaven Runtime, from 2026-12-16: $0.018, $0.0324 and $0.0648 an hour for 2, 4 and 8 vCPU,
  // billed per second. https://heaven.dev/docs/spending, https://heaven.dev/.well-known/runner-prices.json
  ...(
    [
      [2, 0.018],
      [4, 0.0324],
      [8, 0.0648],
    ] as const
  ).map(([n, hourly]) => ({
    provider: "heaven" as const,
    rate: `heaven-${n}vcpu`,
    usd: hourly / 60,
    from: "2026-12-16",
  })),
  // Tuist: tuist-linux (2 vCPU · 8 GB) $0.0024 a minute, tuist-macos (8 vCPU · 24 GB, half an
  // M5 Pro) $0.05, per minute of job time. https://tuist.dev/pricing
  { provider: "tuist", rate: "tuist-linux", usd: 0.0024, from: "2026-12-17" },
  { provider: "tuist", rate: "tuist-macos", usd: 0.05, from: "2026-12-17" },
  // bead: $0.0015 per vCPU-minute at every size (2, 4, 8, 16 vCPU), billed per second.
  // https://bead.run/pricing
  { provider: "bead", rate: "linux", usd: 0.0015, from: "2026-12-12" },
  // GitHub, in a private repo; standard runners are free in public ones.
  // https://docs.github.com/en/billing/reference/actions-runner-pricing
  // The mock: about what Cloudflare charges for the container while it runs, per runner. It bills
  // at least 60 seconds once a runner starts, and reports billed seconds with that minimum applied.
  // https://github.com/relayrunner/mock-provider/blob/main/src/rates.ts
  { provider: "mock", rate: "mock-2vcpu-linux", usd: 0.0036, from: "2026-12-12" },
  { provider: "mock", rate: "mock-4vcpu-linux", usd: 0.0066, from: "2026-12-12" },
  { provider: "github", rate: "linux-1-core", usd: 0.002, from: "2026-11-11" },
  { provider: "github", rate: "linux-2-core", usd: 0.006, from: "2026-11-11" },
  { provider: "github", rate: "linux-arm-2-core", usd: 0.005, from: "2026-11-11" },
  { provider: "github", rate: "windows-2-core", usd: 0.01, from: "2026-11-11" },
  { provider: "github", rate: "windows-arm-2-core", usd: 0.01, from: "2026-11-11" },
  { provider: "github", rate: "macos", usd: 0.062, from: "2026-11-11" },
  ...GITHUB_LARGER.map(({ rate, usd }) => ({ provider: "github", rate, usd, from: "2026-11-20" })),
];

/** A UTC day (YYYY-MM-DD) as epoch ms at its midnight. */
export const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Whether a string is a UTC day, YYYY-MM-DD. */
export const isDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(dayMs(day));

/** The UTC day a moment falls on, YYYY-MM-DD. */
export const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** Price rows, ready to look up. Build one with priceBook. */
export interface PriceBook {
  /** USD for a minute of a rate at `at` (epoch ms), or null when it has no rows. */
  usd(provider: string, rate: string, at: number): number | null;
  /** A rate's rows in effect, oldest first. */
  history(provider: string, rate: string): PriceRow[];
  /**
   * Every moment a price changed, oldest first, as epoch ms. Between two of these every price is
   * fixed, so a report can sum minutes per stretch and price each stretch once.
   */
  changes: number[];
  /**
   * The shape behind a label that doesn't say it, as a workspace's connected provider reported
   * it (a Namespace runner profile). Only a workspace's book has it: see withRunnerShapes.
   */
  shapeOf?(provider: string, label: string): NamespaceShape | undefined;
}

/** A Namespace runner profile's label, which doesn't say the runner's size. */
export const isNamespaceProfile = (label: string) =>
  label.toLowerCase().startsWith("namespace-profile-");

/**
 * A book that also prices the labels whose shapes a workspace's connections reported, keyed by
 * lowercase label. Namespace profiles are the only such labels today.
 */
export function withRunnerShapes(
  book: PriceBook,
  shapes: ReadonlyMap<string, NamespaceShape>,
): PriceBook {
  if (!shapes.size) return book;
  return {
    ...book,
    shapeOf: (provider, label) =>
      provider === "namespace" ? shapes.get(label.toLowerCase()) : undefined,
  };
}

/**
 * Looks up price rows, leaving out any for a rate RATES doesn't list. Rows for the same rate and
 * day replace earlier ones in the list, so rows added on top of BASE_PRICES win.
 */
export function priceBook(rows: PriceRow[]): PriceBook {
  const byRate = new Map<string, Map<string, PriceRow>>();
  for (const row of rows) {
    if (!isRate(row.provider, row.rate)) continue;
    const key = `${row.provider}:${row.rate}`;
    const days = byRate.get(key) ?? new Map<string, PriceRow>();
    days.set(row.from, row);
    byRate.set(key, days);
  }
  const histories = new Map(
    [...byRate].map(([key, days]) => [
      key,
      [...days.values()].sort((a, b) => a.from.localeCompare(b.from)),
    ]),
  );
  const changes = new Set<number>();
  for (const history of histories.values())
    for (const row of history.slice(1)) changes.add(dayMs(row.from));
  const history = (provider: string, rate: string) => histories.get(`${provider}:${rate}`) ?? [];
  return {
    usd(provider, rate, at) {
      let usd: number | null = null;
      for (const [i, row] of history(provider, rate).entries())
        if (i === 0 || dayMs(row.from) <= at) usd = row.usd;
      return usd;
    },
    history,
    changes: [...changes].sort((a, b) => a - b),
  };
}

const RATE_NAMES: Record<string, string> = {
  linux: "Linux x64",
  arm: "Linux Arm",
  windows: "Windows",
  macos: "macOS",
  standard: "Standard",
  premium: "Premium",
  memory: "Memory-heavy",
  ...GITHUB_LABELS,
  // GitHub's larger runners have no fixed label, so they go by size: "Linux Arm 8-core".
  ...Object.fromEntries(GITHUB_LARGER.map(({ rate, name }) => [rate, name])),
};

/** A rate as people say it, such as "Linux Arm" or `ubuntu-slim`. */
export const rateName = (rate: string) => RATE_NAMES[rate] ?? rate;

/** One of a provider's rates with every price it has had, oldest first. */
export interface RatePrices {
  rate: string;
  per: "vcpu" | "runner";
  history: { usd: number; from: string }[];
}

/** A provider's rates and their price history, or none for a provider without list prices. */
export function ratePrices(book: PriceBook, provider: string): RatePrices[] {
  if (!Object.hasOwn(RATES, provider)) return [];
  return Object.entries(RATES[provider as PricedProvider]).map(([rate, per]) => ({
    rate,
    per,
    history: book.history(provider, rate).map(({ usd, from }) => ({ usd, from })),
  }));
}

/** The row of a price history (oldest first) in effect at `at`: the oldest row also covers earlier. */
export const priceAt = <T extends { from: string }>(history: T[], at = Date.now()) =>
  history.findLast((row, i) => i === 0 || dayMs(row.from) <= at);

/** The base list on its own, for places without the API's rows, such as the docs site. */
export const BASE_BOOK = priceBook(BASE_PRICES);

/** "$0.008/min", or "—" without a known price. */
export const rateText = (perMinute: number | null) =>
  perMinute === null ? "—" : `$${Number(perMinute.toFixed(5))}/min`;

/** What a minute on one of GitHub's standard runners cost in a private repo at `at`. */
export const githubRate = (book: PriceBook, runner: GitHubRunner, at = Date.now()) =>
  book.usd("github", runner, at);

/**
 * The larger runner rate (GITHUB_LARGER) a GitHub-hosted job's label names, or null when it names
 * none RelayRunner can price. The larger macOS sizes have fixed labels (`macos-latest-xlarge`);
 * Linux and Windows ones are named by their org, so only a label with its size in it counts,
 * such as `ubuntu-24.04-16core` or `windows-8-cores`.
 */
export function githubLargerRate(label: string): string | null {
  const lower = label.toLowerCase();
  if (/^macos-.+-xlarge$/.test(lower)) return "macos-xl";
  if (/^macos-.+-large$/.test(lower)) return "macos-l";
  const cores = count(NAMED_SIZE.exec(lower));
  const platform = platformOf(lower);
  if (!cores || platform === "macos") return null;
  const os = platform === "windows" ? "windows" : "linux";
  const arm = lower.includes("arm") ? "-arm" : "";
  const gpu = lower.includes("gpu") ? "-gpu" : "";
  const rate = `${os}${arm}-${cores}-core${gpu}`;
  return GITHUB_LARGER.some((runner) => runner.rate === rate) ? rate : null;
}

// A sized service's rate for a label: macOS, Windows, Arm, or Linux on x64.
/** The platform a lowercase runner label names: macos, windows, arm or (otherwise) linux. */
export const platformOf = (label: string) => {
  if (label.includes("macos")) return "macos";
  if (label.includes("windows")) return "windows";
  return label.includes("arm") ? "arm" : "linux";
};

/**
 * The platform a provider's runner label asks for, or null when the label doesn't say (a
 * Namespace profile or a GitHub larger runner is named by whoever made it). For GitHub, `label`
 * is the standard runner's rate, such as `linux-arm-2-core`.
 */
export function runnerPlatform(provider: string, label: string): RunnerPlatform | null {
  const lower = label.toLowerCase();
  if (provider === "github" && !Object.hasOwn(RATES.github, lower)) return null;
  if (provider === "namespace" && isNamespaceProfile(lower)) return null;
  if (provider === "ubicloud") return lower.includes("gpu") ? null : platformOf(lower);
  // FlameWill runs Linux Arm only, and its labels don't say so.
  if (provider === "flamewill") return "arm";
  const platform = platformOf(lower);
  return platform === "windows" && lower.includes("arm") ? "windows-arm" : platform;
}

// Whether a rate is priced per runner rather than per vCPU.
const isRunnerRate = (provider: string, rate: string) =>
  Object.hasOwn(RATES, provider) &&
  (RATES[provider as PricedProvider] as Record<string, string>)[rate] === "runner";

/** Whether RelayRunner knows a hosted provider's list prices, so it can count what jobs cost. */
export const hasListPrices = (provider: string) =>
  provider !== "github" && Object.hasOwn(RATES, provider);

// The size a label asks for, or the service's smallest when it doesn't say.
const vcpusIn = (label: string, pattern: RegExp, fallback: number) => {
  const match = pattern.exec(label);
  return match ? Number(match[1]) : fallback;
};

// Boat's sizes, by label. https://docs.boat.dev/machines
const BOAT_VCPUS: Partial<Record<string, number>> = {
  "boat-small": 2,
  boat: 4,
  "boat-large": 8,
  "boat-xlarge": 16,
};

// Runners named by size rather than vCPU count, by their label's first part.
// bead's sizes by label: bead-small, bead (medium), bead-large, bead-xlarge.
const BEAD_VCPUS: Partial<Record<string, number>> = {
  "bead-small": 2,
  bead: 4,
  "bead-large": 8,
  "bead-xlarge": 16,
};

// A bead label, or one started from a prepared snapshot (bead-small-snapshot-ci-compiler), runs
// on the size before -snapshot-. https://docs.bead.run/use-cases/ci-cd#start-jobs-from-a-prepared-snapshot
const beadVcpus = (label: string) => BEAD_VCPUS[label.replace(/-snapshot-.+$/, "")];

const NAMED_RUNNERS: Partial<Record<string, RunnerSize>> = {
  // https://latchkey.dev/pricing
  "latchkey-small": { vcpus: 2, memoryGb: 8 },
  "latchkey-medium": { vcpus: 4, memoryGb: 16 },
  "latchkey-large": { vcpus: 8, memoryGb: 32 },
  "latchkey-xlarge": { vcpus: 16, memoryGb: 64 },
  // https://celesto.ai/docs/ci/runner-sizes.md (a bare `celesto` is micro)
  "celesto-micro": { vcpus: 1, memoryGb: 2 },
  "celesto-small": { vcpus: 1, memoryGb: 4 },
  "celesto-standard": { vcpus: 2, memoryGb: 4 },
  "celesto-memory": { vcpus: 2, memoryGb: 8 },
  "celesto-large": { vcpus: 4, memoryGb: 16 },
  "celesto-xl": { vcpus: 8, memoryGb: 32 },
  // https://instabox.sh/docs/use-cases/ci (`-snapshot-<name>` may follow the size)
  "instabox-small": { vcpus: 2, memoryGb: 4 },
  "instabox-medium": { vcpus: 4, memoryGb: 8 },
  "instabox-large": { vcpus: 8, memoryGb: 16 },
  "instabox-xlarge": { vcpus: 16, memoryGb: 32 },
  "instabox-2xlarge": { vcpus: 32, memoryGb: 64 },
  "instabox-macos": { vcpus: 6, memoryGb: 8 },
  "instabox-macos-large": { vcpus: 12, memoryGb: 16 },
  // https://lizard.build/ci (`-ubuntu-2404` follows the size)
  "lizard-small": { vcpus: 2, memoryGb: 4 },
  "lizard-medium": { vcpus: 4, memoryGb: 8 },
  "lizard-large": { vcpus: 8, memoryGb: 16 },
  "lizard-big": { vcpus: 16, memoryGb: 32 },
  // https://docs.homemade.dev/ci-runners (nano is half a shared vCPU)
  "homemade-nano": { vcpus: 0.5, memoryGb: 1 },
  "homemade-tiny": { vcpus: 2, memoryGb: 4 },
  "homemade-small": { vcpus: 4, memoryGb: 8 },
  "homemade-medium": { vcpus: 8, memoryGb: 16 },
  "homemade-large": { vcpus: 16, memoryGb: 32 },
  // https://heaven.dev/docs/spending (2 GiB a vCPU). 16 vCPU was the old pool service's only.
  "heaven-2vcpu": { vcpus: 2, memoryGb: 4 },
  "heaven-4vcpu": { vcpus: 4, memoryGb: 8 },
  "heaven-8vcpu": { vcpus: 8, memoryGb: 16 },
  "heaven-16vcpu": { vcpus: 16, memoryGb: 64 },
  // Tuist's default profiles. https://tuist.dev/en/docs/guides/features/runners/profiles
  "tuist-linux": { vcpus: 2, memoryGb: 8 },
  "tuist-macos": { vcpus: 8, memoryGb: 24 },
};

// An Avrea label's size: avrea-ubuntu-24.04-4-vcpu is 4 vCPU · 16 GB (4 GB a vCPU),
// avrea-ubuntu-latest-arm-8-vcpu-16gb the half-memory 8 vCPU, avrea-windows-2025-4-vcpu 4 · 16,
// avrea-macos-26-8-vcpu 8 · 24 (3 GB a vCPU). A bare avrea-ubuntu-latest is 2 vCPU · 8 GB.
// https://docs.avrea.com/runners/
function avreaRunner(label: string): { rate: string; size: RunnerSize } {
  const platform = platformOf(label);
  const match = /-(\d+)-vcpu(?:-(\d+)gb)?$/.exec(label);
  const vcpus = match ? Number(match[1]) : 2;
  const memoryGb = match?.[2] ? Number(match[2]) : vcpus * (platform === "macos" ? 3 : 4);
  const half = (platform === "linux" || platform === "arm") && memoryGb < vcpus * 4;
  return { rate: half ? `${platform}-half-memory` : platform, size: { vcpus, memoryGb } };
}

// Luxor's two macOS sizes. The older mini, small and medium labels run as Half, large and xlarge
// as Full. https://luxor.ai/docs/runners/sizes
const LUXOR_MACOS = {
  "macos-half": { vcpus: 9, memoryGb: 19 },
  "macos-full": { vcpus: 18, memoryGb: 38 },
} as const satisfies Record<string, RunnerSize>;
const LUXOR_MACOS_LABELS: Partial<Record<string, keyof typeof LUXOR_MACOS>> = {
  half: "macos-half",
  mini: "macos-half",
  small: "macos-half",
  medium: "macos-half",
  full: "macos-full",
  large: "macos-full",
  xlarge: "macos-full",
};

// The macOS size a Luxor label asks for: luxor-macos-26-half, luxor-macos-latest-full, or the
// older tenki- spelling.
function luxorMacos(label: string): keyof typeof LUXOR_MACOS | null {
  const match = /^(?:luxor|tenki)-macos-(?:[\d.]+|latest)-([a-z]+)$/.exec(label);
  return match ? (LUXOR_MACOS_LABELS[match[1]!] ?? null) : null;
}

// A Luxor label's size: luxor-ubuntu-medium-4c-8g (or the older tenki-standard-medium-4c-8g) says
// its vCPUs and memory; luxor-macos-26-half names a macOS size.
function luxorSize(label: string): RunnerSize | null {
  const linux = /-(\d+)c-(\d+)g$/.exec(label);
  if (linux) return { vcpus: Number(linux[1]), memoryGb: Number(linux[2]) };
  const macos = luxorMacos(label);
  return macos ? LUXOR_MACOS[macos] : null;
}

// WarpBuild's x64 "xfast" runners: vCPUs by the size in the label (warp-ubuntu-latest-x64-4x-xfast).
const WARPBUILD_XFAST_X64: Partial<Record<string, number>> = { 2: 4, 4: 8, 8: 16, 16: 26 };

function warpbuildRate(label: string): { rate: string; vcpus: number } | null {
  const size = vcpusIn(label, /-(\d+)x(?=-|$)/, 2);
  if (!label.endsWith("-xfast")) return { rate: platformOf(label), vcpus: size };
  if (!label.includes("x64")) return { rate: "xfast", vcpus: size };
  const vcpus = WARPBUILD_XFAST_X64[size];
  return vcpus ? { rate: `xfast-x64-${size}x`, vcpus } : null;
}

// A FlameWill label's size. Its sizes have 4 GB a vCPU, and the older 2vcpu-16gb and 4vcpu-32gb
// labels run (and are billed) as the size with that memory, 4 and 8 vCPU.
// jog[-max][-<n>vcpu], one of Jog's sizes. https://usejog.com/docs/runners/
function jogRate(label: string) {
  const match = /^(jog(?:-max)?)(?:-(\d+)vcpu)?$/.exec(label);
  if (!match) return null;
  const vcpus = Number(match[2] ?? 2);
  if (!(JOG_SIZES as readonly number[]).includes(vcpus)) return null;
  return { rate: `${match[1]}-${vcpus}vcpu`, vcpus };
}

// https://flamewill.com/docs/
function flamewillSize(label: string): RunnerSize | null {
  const memoryGb = Number(/^flamewill-\d+vcpu-(\d+)gb/.exec(label)?.[1]);
  const vcpus = memoryGb / 4;
  return [2, 4, 8, 16].includes(vcpus) ? { vcpus, memoryGb } : null;
}

// Groundbox's sizes, 4 GB a vCPU, on Linux x64, Linux arm64 and Windows.
// https://groundbox.dev/pricing, https://groundbox.dev/docs/ci/arm64 and https://groundbox.dev/windows-ci
const GROUNDBOX_VCPUS = [2, 4, 8, 16];

// Groundbox's one macOS size, a 12 vCPU M6 with 12 GB. https://groundbox.dev/macos-ci
const GROUNDBOX_MACOS: RunnerSize = { vcpus: 12, memoryGb: 12 };
const GROUNDBOX_MACOS_6: RunnerSize = { vcpus: 6, memoryGb: 7 };

// The Groundbox rate a label asks for: `groundbox-4vcpu-ubuntu-2404` is groundbox-4vcpu, a bare
// `groundbox-flex` is groundbox-flex-4vcpu, a bare `groundbox-windows` is groundbox-windows-4vcpu,
// `groundbox-arm` is groundbox-4vcpu-arm, `groundbox-8vcpu-ubuntu-2404-arm` groundbox-8vcpu-arm,
// and `groundbox-macos` is macos. Null for the auto size (`groundbox`, `groundbox-auto-<name>`),
// which picks a size per job, so the label doesn't say.
function groundboxRate(label: string): { rate: string; vcpus: number } | null {
  if (label === "groundbox-macos") return { rate: "macos", vcpus: GROUNDBOX_MACOS.vcpus };
  if (label === "groundbox-macos-6vcpu") return { rate: "macos-6vcpu", vcpus: 6 };
  if (label === "groundbox-flex") return { rate: "groundbox-flex-4vcpu", vcpus: 4 };
  if (label === "groundbox-windows") return { rate: "groundbox-windows-4vcpu", vcpus: 4 };
  if (label === "groundbox-arm") return { rate: "groundbox-4vcpu-arm", vcpus: 4 };
  const arm = /^groundbox-(\d+)vcpu(?:-ubuntu-2[46]04)?-arm$/.exec(label);
  if (arm) {
    const vcpus = Number(arm[1]);
    return GROUNDBOX_VCPUS.includes(vcpus) ? { rate: `groundbox-${vcpus}vcpu-arm`, vcpus } : null;
  }
  const windows = /^groundbox-windows-(\d+)vcpu$/.exec(label);
  if (windows) {
    const vcpus = Number(windows[1]);
    return GROUNDBOX_VCPUS.includes(vcpus)
      ? { rate: `groundbox-windows-${vcpus}vcpu`, vcpus }
      : null;
  }
  const match = /^groundbox-(flex-)?(\d+)vcpu(?:-ubuntu-2[46]04)?$/.exec(label);
  const vcpus = Number(match?.[2]);
  return match && GROUNDBOX_VCPUS.includes(vcpus)
    ? { rate: `groundbox-${match[1] ?? ""}${vcpus}vcpu`, vcpus }
    : null;
}

/** A runner's platform and size, as a Namespace label or profile gives it. */
export interface NamespaceShape {
  platform: ReturnType<typeof platformOf>;
  vcpus: number;
  memoryGb: number;
}

// Shapes Namespace prices off its formula, in unit minutes a minute before the platform's
// multiplier. https://namespace.so/pricing#shape-unit-minutes
const NAMESPACE_UNITS: Partial<Record<string, number>> = {
  "linux-64x128": 80,
  "linux-64x256": 160,
  "linux-64x512": 320,
  "arm-64x128": 80,
  "arm-64x256": 160,
  "arm-64x512": 320,
  "macos-6x28": 7.5,
  "macos-12x56": 18,
  "macos-16x56": 20,
};

/**
 * Unit minutes a minute of a Namespace shape uses, before the platform's multiplier: the larger
 * of its vCPUs and half its memory in GB. macOS counts vCPUs only, and a few shapes have their
 * own number.
 */
export function namespaceUnits({ platform, vcpus, memoryGb }: NamespaceShape) {
  const listed = NAMESPACE_UNITS[`${platform}-${vcpus}x${memoryGb}`];
  if (listed !== undefined) return listed;
  return platform === "macos" ? vcpus : Math.max(vcpus, memoryGb / 2);
}

// nscloud-ubuntu-24.04-amd64-4x16, nscloud-ubuntu-24.04-arm64-8x32, nscloud-macos-sequoia-arm64-6x14.
// A runner profile (namespace-profile-<name>) doesn't say its shape.
function namespaceShape(label: string): NamespaceShape | null {
  const match = /^nscloud-.*-(\d+)x(\d+)$/.exec(label);
  if (!match) return null;
  return { platform: platformOf(label), vcpus: Number(match[1]), memoryGb: Number(match[2]) };
}

/** What a minute on a Namespace shape costs at list price at `at`, or null without a price. */
function namespaceRate(book: PriceBook, shape: NamespaceShape, at: number) {
  const usd = book.usd("namespace", shape.platform, at);
  return usd === null ? null : usd * namespaceUnits(shape);
}

// A Tuist default profile's size, or null for a profile the account made, which can be any size.
const tuistRunner = (label: string) =>
  label === "tuist-linux" || label === "tuist-macos" ? (NAMED_RUNNERS[label] ?? null) : null;

// The size-named runner a label asks for: `celesto` is micro, `instabox-medium-snapshot-x` medium.
const namedRunner = (label: string) => {
  if (label === "celesto") return "celesto-micro";
  if (/^instabox-macos-large(?:-|$)/.test(label)) return "instabox-macos-large";
  const [provider, size] = label.split("-");
  return `${provider}-${size}`;
};

/**
 * The rate a label is priced at and its vCPU count, or null when RelayRunner can't tell. Tests
 * check labels against this rather than against prices, which change.
 */
export function labelRate(
  provider: ProviderId,
  label: string,
): { rate: string; vcpus: number } | null {
  switch (provider) {
    // blacksmith-4vcpu-ubuntu-2404, blacksmith-2vcpu-ubuntu-2404-arm, blacksmith-6vcpu-macos-15
    case "blacksmith":
      return { rate: platformOf(label), vcpus: vcpusIn(label, /-(\d+)vcpu-/, 2) };
    // depot-ubuntu-24.04-8, depot-ubuntu-24.04-arm, depot-windows-2025-4, depot-macos-15
    // (macOS comes in one size, 8 vCPU.)
    case "depot":
      return {
        rate: platformOf(label),
        vcpus: label.includes("macos") ? 8 : vcpusIn(label, /-(\d{1,2})$/, 2),
      };
    // warp-ubuntu-latest-x64-4x, warp-ubuntu-2404-arm64-2x-spot, warp-macos-15-arm64-6x,
    // warp-ubuntu-latest-x64-4x-xfast
    case "warpbuild":
      return warpbuildRate(label);
    // boat-small, boat, boat-large, boat-xlarge, each optionally followed by /options.
    case "boat": {
      const size = label.split("/")[0]!;
      const vcpus = BOAT_VCPUS[size];
      return vcpus ? { rate: size, vcpus } : null;
    }
    // starsling-ubuntu-24.04-8; no suffix is 4 vCPU. GPU runners aren't priced here.
    case "starsling":
      if (label.includes("gpu")) return null;
      return { rate: "linux", vcpus: vcpusIn(label, /-\d+\.\d+-(\d+)$/, 4) };
    // monkci-ubuntu-24.04-4; monkci-ubuntu-latest is the largest, 32 vCPU.
    case "monkci":
      return { rate: "linux", vcpus: vcpusIn(label, /-\d+\.\d+-(\d+)$/, 32) };
    // runloft-ubuntu-24.04[-arm][-8cpu], runloft-windows-2025-4cpu, runloft-macos-15, runloft-2cpu
    case "runloft":
      // macOS is one size, 6 vCPU, priced per runner.
      if (label.includes("macos")) return { rate: "macos", vcpus: 6 };
      return { rate: platformOf(label), vcpus: vcpusIn(label, /-(\d+)cpu$/, 2) };
    // berrybox-4vcpu-ubuntu-2404, berrybox-memory-2vcpu-ubuntu-2404, berrybox-ubuntu-latest (2)
    case "berrybox":
      return {
        rate: label.includes("-memory-") ? "memory" : "linux",
        vcpus: vcpusIn(label, /-(\d+)vcpu-/, 2),
      };
    case "latchkey":
    case "celesto":
    case "instabox":
    case "lizard":
    case "homemade":
    case "heaven": {
      const rate = namedRunner(label);
      const size = NAMED_RUNNERS[rate];
      return size ? { rate, vcpus: size.vcpus } : null;
    }
    // groundbox-4vcpu[-ubuntu-2404], groundbox-flex[-8vcpu], groundbox-windows[-8vcpu],
    // groundbox-macos; the auto size isn't priced here.
    case "groundbox":
      return groundboxRate(label);
    // tuist-linux and tuist-macos, the default profiles. Another profile doesn't say its size.
    case "tuist": {
      const size = tuistRunner(label);
      return size ? { rate: label, vcpus: size.vcpus } : null;
    }
    // checklane-8vcpu[-ubuntu-2404][-kvm]. A bare `checklane` is the org's default runner, 4 vCPU
    // until an admin picks another.
    case "checklane":
      return { rate: "linux", vcpus: vcpusIn(label, /^checklane-(\d+)vcpu(?=-|$)/, 4) };
    // avrea-ubuntu-24.04[-arm]-4-vcpu[-8gb], avrea-windows-2025-4-vcpu, avrea-macos-26-8-vcpu
    case "avrea": {
      const { rate, size } = avreaRunner(label);
      return { rate, vcpus: size.vcpus };
    }
    // luxor-ubuntu-medium-4c-8g, luxor-macos-26-half
    case "luxor": {
      const macos = luxorMacos(label);
      if (macos) return { rate: macos, vcpus: LUXOR_MACOS[macos].vcpus };
      const size = luxorSize(label);
      return size && platformOf(label) === "linux" ? { rate: "linux", vcpus: size.vcpus } : null;
    }
    // jog, jog-8vcpu, jog-max, jog-max-8vcpu. A bare `jog` or `jog-max` is 2 vCPU.
    case "jog":
      return jogRate(label);
    // bead-small, bead, bead-large, bead-xlarge
    case "bead": {
      const vcpus = beadVcpus(label);
      return vcpus ? { rate: "linux", vcpus } : null;
    }
    // flamewill-4vcpu-16gb-ubuntu-2404
    case "flamewill": {
      const size = flamewillSize(label);
      return size ? { rate: `flamewill-${size.vcpus}vcpu`, vcpus: size.vcpus } : null;
    }
    // nscloud-ubuntu-24.04-amd64-4x16. Priced per unit minute, so `vcpus` is the shape's units.
    case "namespace": {
      const shape = namespaceShape(label);
      return shape ? { rate: shape.platform, vcpus: namespaceUnits(shape) } : null;
    }
    // ubicloud, ubicloud-standard-4, ubicloud-standard-2-arm, ubicloud-premium-8-ubuntu-2404.
    // New accounts get premium x64 runners by default, even for -standard- labels, so x64 is
    // priced at premium. Arm has no premium runners.
    // https://www.ubicloud.com/docs/about/pricing
    case "ubicloud":
      if (label.includes("gpu")) return null;
      return {
        rate: label.includes("premium") || !label.includes("arm") ? "premium" : "standard",
        vcpus: vcpusIn(label, /-(?:standard|premium)-(\d+)/, 2),
      };
    default:
      return null;
  }
}

/**
 * What a minute cost on a runner type at `at` (epoch ms, now by default), at list price, by the
 * label that names it (as the Job times environment carries it, lowercase), or null when
 * RelayRunner doesn't know: Groundbox's auto size and RunsOn don't say their size in the label,
 * a Namespace profile is priced only from a workspace's book (withRunnerShapes), and GitHub's
 * runners are priced by githubRate.
 */
export function listRate(
  book: PriceBook,
  provider: ProviderId,
  label: string,
  at = Date.now(),
): number | null {
  const sized = labelRate(provider, label);
  if (!sized) {
    const shape = book.shapeOf?.(provider, label);
    return shape ? namespaceRate(book, shape, at) : null;
  }
  const usd = book.usd(provider, sized.rate, at);
  if (usd === null) return null;
  return isRunnerRate(provider, sized.rate) ? usd : usd * sized.vcpus;
}

/** How big a runner is: its vCPUs, and its memory when the label or the service says. */
export interface RunnerSize {
  vcpus: number;
  memoryGb?: number;
}

// GitHub's runners in a private repo, by the rate that names them. Standard macOS isn't here: its
// size differs by image (Intel or Apple silicon).
const GITHUB_SIZES: Partial<Record<string, RunnerSize>> = {
  "linux-1-core": { vcpus: 1, memoryGb: 5 },
  "linux-2-core": { vcpus: 2, memoryGb: 8 },
  "linux-arm-2-core": { vcpus: 2, memoryGb: 8 },
  "windows-2-core": { vcpus: 2, memoryGb: 8 },
  "windows-arm-2-core": { vcpus: 2, memoryGb: 8 },
  ...Object.fromEntries(GITHUB_LARGER.map(({ rate, size }) => [rate, size])),
};

// Cloudflare Containers instance types RelayRunner runs jobs on.
const CLOUDFLARE_SIZES: Partial<Record<string, RunnerSize>> = {
  "standard-1": { vcpus: 0.5, memoryGb: 4 },
  "standard-2": { vcpus: 1, memoryGb: 6 },
  "standard-3": { vcpus: 2, memoryGb: 8 },
  "standard-4": { vcpus: 4, memoryGb: 12 },
};

// A size written into a label its owner named, such as `ubuntu-24.04-16core` or `linux-8-cores`.
const NAMED_SIZE = /(?:^|[-_.])(\d{1,3})-?(?:v?cpus?|cores?)(?=$|[-_.])/;

const count = (match: RegExpExecArray | null) => (match ? Number(match[1]) || null : null);

/**
 * A runner's size by its provider and the label that names it (lowercase, as the Job times
 * environment carries it), or null when RelayRunner can't tell, such as a Namespace profile.
 */
export function runnerSize(provider: string, label: string): RunnerSize | null {
  switch (provider) {
    case "github":
      return GITHUB_SIZES[label] ?? named(label);
    case "cloudflare":
      return CLOUDFLARE_SIZES[label] ?? null;
    // nscloud-ubuntu-22.04-amd64-4x16: 4 vCPU, 16 GB. Profiles don't say.
    case "namespace": {
      const match = /-(\d+)x(\d+)$/.exec(label);
      return match ? { vcpus: Number(match[1]), memoryGb: Number(match[2]) } : null;
    }
    // boat-small is 2 vCPU · 4 GB; each size up doubles both.
    case "boat": {
      const vcpus = BOAT_VCPUS[label.split("/")[0]!];
      return vcpus ? { vcpus, memoryGb: vcpus * 2 } : null;
    }
    // Named sizes, with their memory.
    case "latchkey":
    case "celesto":
    case "instabox":
    case "lizard":
    case "homemade":
    case "heaven":
      return NAMED_RUNNERS[namedRunner(label)] ?? null;
    case "avrea":
      return avreaRunner(label).size;
    case "tuist":
      return tuistRunner(label);
    case "luxor":
      return luxorSize(label);
    case "flamewill":
      return flamewillSize(label);
    // groundbox-8vcpu and groundbox-windows-8vcpu are 8 vCPU · 32 GB, groundbox-macos 12 vCPU · 12 GB.
    // The auto size doesn't say.
    case "groundbox": {
      if (label === "groundbox-macos") return GROUNDBOX_MACOS;
      if (label === "groundbox-macos-6vcpu") return GROUNDBOX_MACOS_6;
      const vcpus = groundboxRate(label)?.vcpus;
      return vcpus ? { vcpus, memoryGb: vcpus * 4 } : null;
    }
    // checklane-8vcpu is 8 vCPU · 32 GB: 4 GB a vCPU. https://checklane.sh/docs/runners
    case "checklane": {
      const vcpus = labelRate("checklane", label)!.vcpus;
      return { vcpus, memoryGb: vcpus * 4 };
    }
    // jog-8vcpu is 8 vCPU · 32 GB: 4 GB a vCPU. https://usejog.com/docs/runners/
    case "jog": {
      const vcpus = jogRate(label)?.vcpus;
      return vcpus ? { vcpus, memoryGb: vcpus * 4 } : null;
    }
    // bead-large is 8 vCPU · 16 GB: 2 GB a vCPU. https://docs.bead.run/use-cases/ci-cd
    case "bead": {
      const vcpus = beadVcpus(label);
      return vcpus ? { vcpus, memoryGb: vcpus * 2 } : null;
    }
    // The runner= part of its labels, such as 2cpu-linux-x64.
    case "runs-on": {
      const vcpus = count(/^(\d+)cpu-/.exec(label));
      return vcpus ? { vcpus } : null;
    }
    default: {
      // The sized services, else a size in the label (other runners, providers added in the admin).
      const sized = labelRate(provider as ProviderId, label);
      return sized ? { vcpus: sized.vcpus } : named(label);
    }
  }
}

function named(label: string): RunnerSize | null {
  const vcpus = count(NAMED_SIZE.exec(label));
  return vcpus ? { vcpus } : null;
}

/** "4 vCPU · 16 GB", or null for an unknown size. */
export function sizeText(size: RunnerSize | null | undefined): string | null {
  if (!size) return null;
  const vcpus = `${size.vcpus} vCPU`;
  return size.memoryGb ? `${vcpus} · ${size.memoryGb} GB` : vcpus;
}
