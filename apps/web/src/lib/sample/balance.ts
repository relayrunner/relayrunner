// The prepaid balance for the dev preview (lib/sample/answers.ts).
import type { Balance, BalanceCharge, BalanceCharges } from "@/lib/balance";

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// The mock's prices a minute, in micro-dollars (packages/providers/src/prices.ts).
const RATES = { "mock-2vcpu-linux": 3600, "mock-4vcpu-linux": 6600 } as const;
const JOBS = ["build", "test (ubuntu)", "lint", "e2e", "typecheck"];

/** Charges a busy workspace ran up over the past few days, newest first: 40 of them. */
function sampleCharges(now: number): BalanceCharge[] {
  return Array.from({ length: 40 }, (_, i) => {
    const rate = i % 3 === 0 ? "mock-4vcpu-linux" : "mock-2vcpu-linux";
    const billedSeconds = 20 + ((i * 37) % 400);
    return {
      id: `request-${40 - i}`,
      createdAt: new Date(now - (i * 97 + 14) * MINUTE_MS).toISOString(),
      provider: "mock",
      rate,
      microsPerMinute: RATES[rate],
      billedSeconds,
      amountMicros: Math.ceil((billedSeconds * RATES[rate]) / 60),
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
              jobName: i === 4 ? null : JOBS[i % JOBS.length]!,
            },
    };
  });
}

/** A page of the sample charges, paged the way the API pages them. */
export function sampleChargesPage(before: string | null): BalanceCharges {
  const all = sampleCharges(Date.now());
  const start = before === null ? 0 : Math.max(0, all.findIndex((row) => row.id === before) + 1);
  const page = all.slice(start, start + 25);
  return { charges: page, next: start + 25 < all.length ? page.at(-1)!.id : null };
}

/** A workspace that topped up three times and has run jobs on the mock since. */
export function sampleBalance(): Balance {
  const now = Date.now();
  const topUp = (id: string, usd: number, daysAgo: number, name: string | null) => ({
    id,
    amountMicros: usd * 1_000_000,
    createdAt: new Date(now - daysAgo * DAY_MS).toISOString(),
    createdBy: name ? { name, image: null } : null,
  });
  const topUps = [
    topUp("credit-3", 100, 2, "Maya Chen"),
    topUp("credit-2", 50, 12, "Sam Ortiz"),
    topUp("credit-1", 25, 31, null),
  ];
  const credits = topUps.reduce((sum, row) => sum + row.amountMicros, 0);
  const charged = sampleCharges(now).reduce((sum, row) => sum + row.amountMicros, 0);
  return {
    balanceMicros: credits - charged,
    topUps,
    minTopUpUsd: 1,
    maxTopUpUsd: 500,
  };
}
