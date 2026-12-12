// The prepaid balance for the dev preview (lib/sample/answers.ts).
import type { Balance } from "@/lib/balance";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A workspace that topped up three times. */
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
  return {
    balanceMicros: topUps.reduce((sum, row) => sum + row.amountMicros, 0),
    topUps,
    minTopUpUsd: 10,
    maxTopUpUsd: 500,
  };
}
