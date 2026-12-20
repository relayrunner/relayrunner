// The prepaid balance for the dev preview (lib/sample/answers.ts).
import type {
  AutoTopUp,
  Balance,
  BalanceLedger,
  LedgerEntry,
  LedgerHold,
  SpendMonth,
  SpendRow,
} from "@/lib/balance";
import { sampleParam } from "./param.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// The mock's prices a minute, in micro-dollars (packages/providers/src/prices.ts).
const PRICES = { "linux-x64-2cpu-8gib": 3600, "linux-x64-4cpu-16gib": 6600 } as const;
const JOBS = ["build", "test (ubuntu)", "e2e", "typecheck", "docs"];

/** An entry before its running balance is worked out. */
type Unbalanced<T = LedgerEntry> = T extends LedgerEntry ? Omit<T, "balanceAfterMicros"> : never;

/**
 * Charges a busy workspace ran up over the past few days, newest first: 40 of them. Every fourth
 * is a lint job of a few seconds to a minute, which costs less than a cent.
 */
function sampleCharges(now: number): Unbalanced[] {
  return Array.from({ length: 40 }, (_, i): Unbalanced => {
    const short = i % 4 === 1;
    const machine = !short && i % 3 === 0 ? "linux-x64-4cpu-16gib" : "linux-x64-2cpu-8gib";
    const billedSeconds = short ? 4 + ((i * 13) % 57) : 240 + ((i * 233) % 2100);
    return {
      kind: "charge",
      id: `request-${40 - i}`,
      createdAt: new Date(now - (i * 97 + 14) * MINUTE_MS).toISOString(),
      provider: "mock",
      machine,
      microsPerMinute: PRICES[machine],
      billedSeconds,
      amountMicros: -Math.ceil((billedSeconds * PRICES[machine]) / 60),
      run:
        // One whose request is gone, and one whose job GitHub never named.
        i === 7
          ? null
          : {
              repositoryId: 1,
              repository: "acme/api",
              runId: 9_100_000 + i,
              runAttempt: 1,
              jobId: i === 4 ? null : 70_000_000 + i,
              jobName: i === 4 ? null : short ? "lint" : JOBS[i % JOBS.length]!,
            },
    };
  });
}

/**
 * Small top-ups between the charges, the oldest a grant from RelayRunner, and the newest two
 * charged by auto top-up.
 */
function sampleTopUps(now: number): Unbalanced[] {
  const topUp = (
    id: string,
    usd: number,
    minutesAgo: number,
    name: string | null,
    from: "member" | "auto" | "grant" = "member",
  ): Unbalanced => ({
    kind: "top-up",
    id,
    createdAt: new Date(now - minutesAgo * MINUTE_MS).toISOString(),
    amountMicros: usd * 1_000_000,
    auto: from === "auto",
    granted: from === "grant",
    createdBy: name ? { name, image: null } : null,
  });
  return [
    topUp("credit-5", 25, 3 * 97 + 40, null, "auto"),
    topUp("credit-4", 25, 6 * 97 + 40, null, "auto"),
    topUp("credit-3", 25, 9 * 97 + 40, "Maya Chen"),
    topUp("credit-2", 1, 27 * 97 + 40, "Sam Ortiz"),
    topUp("credit-1", 1, (4 * DAY_MS) / MINUTE_MS, null, "grant"),
  ];
}

/** Every sample entry, newest first, with the balance after each. */
function sampleLedger(now: number): LedgerEntry[] {
  const oldestFirst = [...sampleCharges(now), ...sampleTopUps(now)].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  let balance = 0;
  return oldestFirst
    .map((entry) => {
      balance += entry.amountMicros;
      return { ...entry, balanceAfterMicros: balance } as LedgerEntry;
    })
    .reverse();
}

/** 60 minutes at the mock's priciest rate (apps/api/src/holds.ts). */
const HOLD_MICROS = 60 * PRICES["linux-x64-4cpu-16gib"];

/** Two jobs still running on the mock, and one routed that GitHub hasn't queued yet. */
function sampleHolds(now: number): LedgerHold[] {
  const run = (i: number, jobName: string) => ({
    repositoryId: 1,
    repository: "acme/api",
    runId: 9_200_000 + i,
    runAttempt: 1,
    jobId: 71_000_000 + i,
    jobName,
  });
  return [
    {
      id: "route:relayrunner-mock-7f2c",
      createdAt: new Date(now - 1 * MINUTE_MS).toISOString(),
      amountMicros: HOLD_MICROS,
      provider: "mock",
      run: null,
    },
    {
      id: "request-42",
      createdAt: new Date(now - 4 * MINUTE_MS).toISOString(),
      amountMicros: HOLD_MICROS,
      provider: "mock",
      run: run(2, "e2e"),
    },
    {
      id: "request-41",
      createdAt: new Date(now - 9 * MINUTE_MS).toISOString(),
      amountMicros: HOLD_MICROS,
      provider: "mock",
      run: run(1, "test (ubuntu)"),
    },
  ];
}

const cursor = (entry: LedgerEntry) => `${entry.kind}.${entry.id}`;

/** A page of the sample ledger, paged the way the API pages it. */
export function sampleLedgerPage(before: string | null): BalanceLedger {
  const all = sampleLedger(Date.now());
  const start = before === null ? 0 : all.findIndex((entry) => cursor(entry) === before) + 1;
  const page = all.slice(start, start + 25);
  return {
    held: before === null ? sampleHolds(Date.now()) : [],
    entries: page,
    next: start + 25 < all.length ? cursor(page.at(-1)!) : null,
  };
}

/**
 * A workspace with jobs on the mock, some still running with money held for them. With
 * `?sample=low-balance`, one whose balance can't cover another mock runner.
 */
/**
 * Auto top-up for the preview: on with a saved card, or `?sample=auto-top-up-off` with no card, or
 * `?sample=auto-top-up-failed` after a declined refill.
 */
export function sampleAutoTopUp(): AutoTopUp {
  const base: AutoTopUp = {
    enabled: true,
    thresholdUsd: 10,
    amountUsd: 25,
    maxThresholdUsd: 1000,
    card: { brand: "visa", last4: "4242", expMonth: 8, expYear: 2029 },
    failure: null,
    monthUsd: 50,
    monthMaxUsd: 1000,
  };
  const param = sampleParam();
  if (param === "auto-top-up-off") return { ...base, enabled: false, card: null, monthUsd: 0 };
  if (param === "auto-top-up-failed")
    return {
      ...base,
      enabled: false,
      failure: {
        kind: "declined",
        message: "Your card has insufficient funds.",
        at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      },
    };
  return base;
}

export function sampleBalance(): Balance {
  // A workspace that never added funds.
  if (sampleParam() === "empty-balance")
    return {
      balanceMicros: 0,
      heldMicros: 0,
      spendableMicros: 0,
      lowFor: [],
      minTopUpUsd: 1,
      maxTopUpUsd: 500,
      autoTopUp: sampleAutoTopUp(),
    };
  if (sampleParam() === "low-balance")
    return {
      balanceMicros: 250_000,
      heldMicros: 0,
      spendableMicros: 250_000,
      lowFor: ["mock"],
      minTopUpUsd: 1,
      maxTopUpUsd: 500,
      autoTopUp: sampleAutoTopUp(),
    };
  const now = Date.now();
  const balanceMicros = sampleLedger(now)[0]!.balanceAfterMicros;
  const heldMicros = sampleHolds(now).reduce((sum, hold) => sum + hold.amountMicros, 0);
  return {
    balanceMicros,
    heldMicros,
    spendableMicros: balanceMicros - heldMicros,
    lowFor: [],
    minTopUpUsd: 1,
    maxTopUpUsd: 500,
    autoTopUp: sampleAutoTopUp(),
  };
}

const SAMPLE_SPEND_ROWS: SpendRow[] = [
  { provider: "blacksmith", method: "subscription", jobs: 1_284, costMicros: 38_420_000 },
  { provider: "groundbox", method: "balance", jobs: 412, costMicros: 12_870_000 },
  { provider: "groundbox", method: "subscription", jobs: 318, costMicros: 7_150_000 },
  { provider: "modal", method: "byok", jobs: 96, costMicros: 4_310_000 },
  { provider: "depot", method: "subscription", jobs: 157, costMicros: 3_960_000 },
  { provider: "mock", method: "balance", jobs: 38, costMicros: 760_000 },
];

/** A month's sample spend: this month's rows, scaled for earlier months. `?sample=empty-spend` has none. */
export function sampleSpend(month: string | null): SpendMonth {
  const now = new Date();
  const months = [0, 1, 2].map((back) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 7),
  );
  const at = Math.max(0, months.indexOf(month ?? months[0]!));
  const scale = [1, 1.6, 1.3][at]!;
  const rows =
    sampleParam() === "empty-spend"
      ? []
      : SAMPLE_SPEND_ROWS.map((row) => ({
          ...row,
          jobs: Math.round(row.jobs * scale),
          costMicros: Math.round(row.costMicros * scale),
        }));
  const totals = { balance: 0, byok: 0, subscription: 0 };
  for (const row of rows) totals[row.method] += row.costMicros;
  return { month: months[at]!, months, totals, rows };
}
