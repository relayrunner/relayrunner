// Receipts: what a workspace paid for each partner runner that took its job (schema.receipt). The
// ProviderRunner (src/durable-objects/provider-runner.ts) builds one when the provider reports the
// runner's usage as final, and writes it through writeReceipt until the insert lands. The charge is
// the provider's billed seconds at sellPrice(), the meter the provider invoices from; GitHub's job
// times ride along as evidence. Holds and a ledger come later, so one running job can take the
// balance a little below zero.
import { dayOf, sellPrice } from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import type { RunnerUsage } from "./sandboxes/provider-api.ts";
import { type Db, schema } from "./db/index.ts";

const table = schema.receipt;

export type ReceiptRow = typeof table.$inferInsert;

/** What the provider's final usage report said, kept until the receipt is written. */
export interface FinalUsage {
  rate: string;
  billedSeconds: number;
  usageStartedAt: number | null;
  usageEndedAt: number | null;
}

/** GitHub's word on the job this runner ran, as evidence. */
export interface JobEvidence {
  jobId: number | null;
  startedAt: number | null;
  completedAt: number | null;
}

const time = (value: string | null | undefined) => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

/** A final usage report's facts, or null when it isn't one RelayRunner can charge from. */
export function finalUsage(usage: RunnerUsage | null): FinalUsage | null {
  if (usage?.status !== "final") return null;
  const { rate, billed_seconds: seconds } = usage;
  if (typeof rate !== "string" || !rate || !Number.isSafeInteger(seconds) || seconds < 0)
    return null;
  return {
    rate,
    billedSeconds: seconds,
    usageStartedAt: time(usage.start),
    usageEndedAt: time(usage.end),
  };
}

/** Millionths of a dollar for `seconds` at a price a minute, rounded up to a whole micro-dollar. */
export const chargeMicros = (seconds: number, microsPerMinute: number) =>
  Math.ceil((seconds * microsPerMinute) / 60);

/**
 * The receipt for a runner, priced at sellPrice() on the UTC day the provider accepted it. Null
 * when the rate has no sell price. Every input is fixed once the usage is final, so building it
 * again for a retry gives the same row.
 */
export function receiptRow(input: {
  requestId: string;
  workspaceId: string;
  githubAccountId: number;
  provider: string;
  acceptedAt: number;
  createdAt: number;
  usage: FinalUsage;
  job: JobEvidence | null;
}): ReceiptRow | null {
  const { usage, job } = input;
  const price = sellPrice(input.provider, usage.rate, dayOf(new Date(input.acceptedAt)));
  if (!price) return null;
  const date = (at: number | null | undefined) => (at == null ? null : new Date(at));
  return {
    requestId: input.requestId,
    workspaceId: input.workspaceId,
    githubAccountId: input.githubAccountId,
    provider: input.provider,
    rate: usage.rate,
    billedSeconds: usage.billedSeconds,
    microsPerMinute: price.microsPerMinute,
    amountMicros: chargeMicros(usage.billedSeconds, price.microsPerMinute),
    usageStartedAt: date(usage.usageStartedAt),
    usageEndedAt: date(usage.usageEndedAt),
    jobId: job?.jobId ?? null,
    jobStartedAt: date(job?.startedAt),
    jobCompletedAt: date(job?.completedAt),
    acceptedAt: new Date(input.acceptedAt),
    createdAt: new Date(input.createdAt),
  };
}

/**
 * Writes a receipt. Safe to repeat: a second write for the same request does nothing, which also
 * covers a write D1 applied but reported as failed. Throws when D1 fails, so the caller retries.
 */
export async function writeReceipt(db: Db, row: ReceiptRow) {
  await insertReceipt(db, row);
}

/** The receipt insert as a statement, for a db.batch. Safe to repeat, like writeReceipt. */
export const insertReceipt = (db: Db, row: ReceiptRow) =>
  db.insert(table).values(row).onConflictDoNothing({ target: table.requestId });

/** The GitHub account an installation is on, or null when the installation is gone. */
export async function githubAccountOf(db: Db, installationId: number): Promise<number | null> {
  const [row] = await db
    .select({ accountId: schema.githubInstallation.accountId })
    .from(schema.githubInstallation)
    .where(eq(schema.githubInstallation.id, installationId))
    .limit(1);
  return row?.accountId ?? null;
}
