// Purchases: what RelayRunner owes a partner provider for each runner lease (schema.purchase). The
// ProviderRunner (src/durable-objects/provider-runner.ts) builds one for every runner it asked for
// once the provider reports the runner's usage as final, whether or not the runner took its job,
// and writes it through writePurchase until the insert lands. The amount is the provider's billed
// seconds at costPrice(). It's the supplier side of the lease; the receipt (src/receipts.ts) is
// the customer side, and the two never read each other.
import { costPrice, dayOf } from "@relayrunner/providers";
import { chargeMicros, type FinalUsage } from "./receipts.ts";
import { type Db, schema } from "./db/index.ts";

const table = schema.purchase;

export type PurchaseRow = typeof table.$inferInsert;

/**
 * The purchase for a runner lease, priced at costPrice() on the UTC day the provider accepted it.
 * Null when the rate has no cost price. Every input is fixed once the usage is final, so building
 * it again for a retry gives the same row.
 */
export function purchaseRow(input: {
  requestId: string;
  workspaceId: string;
  githubAccountId: number;
  provider: string;
  acceptedAt: number;
  createdAt: number;
  usage: FinalUsage;
  tookJob: boolean;
}): PurchaseRow | null {
  const { usage } = input;
  const price = costPrice(input.provider, usage.rate, dayOf(new Date(input.acceptedAt)));
  if (!price) return null;
  const date = (at: number | null) => (at == null ? null : new Date(at));
  return {
    requestId: input.requestId,
    workspaceId: input.workspaceId,
    githubAccountId: input.githubAccountId,
    provider: input.provider,
    rate: usage.rate,
    billedSeconds: usage.billedSeconds,
    microsPerMinute: price.microsPerMinute,
    amountMicros: chargeMicros(usage.billedSeconds, price.microsPerMinute),
    tookJob: input.tookJob,
    usageStartedAt: date(usage.usageStartedAt),
    usageEndedAt: date(usage.usageEndedAt),
    acceptedAt: new Date(input.acceptedAt),
    createdAt: new Date(input.createdAt),
  };
}

/**
 * Writes a purchase. Safe to repeat: a second write for the same lease does nothing, which also
 * covers a write D1 applied but reported as failed. Throws when D1 fails, so the caller retries.
 */
export async function writePurchase(db: Db, row: PurchaseRow) {
  await insertPurchase(db, row);
}

/** The purchase insert as a statement, for a db.batch. Safe to repeat, like writePurchase. */
export const insertPurchase = (db: Db, row: PurchaseRow) =>
  db.insert(table).values(row).onConflictDoNothing({ target: table.requestId });
