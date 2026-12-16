// Receipts: what a workspace paid for each partner runner that took its job (schema.receipt). The
// ProviderRunner (src/durable-objects/provider-runner.ts) builds one when the provider reports the
// runner's usage as final, and writes it through writeReceipt until the insert lands. The charge is
// the provider's billed seconds at sellPrice(), the meter the provider invoices from; GitHub's job
// times ride along as evidence. Holds and a ledger come later, so one running job can take the
// balance a little below zero.
import {
  amountMicros,
  ceilSeconds,
  dayOf,
  decimalUnits,
  sellPrice,
  unitsDecimal,
} from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import type { RunnerUsage } from "./sandboxes/provider-api.ts";
import { type Db, schema } from "./db/index.ts";

const table = schema.receipt;

export type ReceiptRow = typeof table.$inferInsert;

/** What the provider's final usage report said, kept until the receipt is written. */
export interface FinalUsage {
  rate: string;
  // Machine-seconds owed at the rate: the owed lines' exact sum, as a decimal string.
  quantity: string;
  // The quantity rounded up to whole seconds, for the integer billed_seconds columns.
  billedSeconds: number;
  usageStartedAt: number | null;
  usageEndedAt: number | null;
  // bound: the provider missed its finality deadline, so the lease settled at bound B.
  // capped: the provider reported more than bound B, which isn't owed.
  settled?: "bound" | "capped";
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

// Usage line units RelayRunner owes for a machine rate, as seconds per unit.
const MACHINE_UNITS: Record<string, bigint> = { machine_second: 1n, machine_hour: 3600n };

/**
 * A final usage report's facts for the rate the provider accepted, or null when it isn't one
 * RelayRunner can charge from. Only lines at the accepted rate, in a machine unit, are owed; the
 * rest are left out and returned as `ignored` to log. A final report with no lines owes nothing.
 */
export function finalUsage(
  usage: RunnerUsage | null,
  rate: string | undefined,
): (FinalUsage & { ignored: number }) | null {
  if (usage?.status !== "final" || !rate || !Array.isArray(usage.lines)) return null;
  let total = 0n;
  let ignored = 0;
  let start: number | null = null;
  let end: number | null = null;
  for (const line of usage.lines) {
    const units = decimalUnits(line?.quantity);
    const per = MACHINE_UNITS[line?.unit];
    if (units === null) return null;
    if (line.rate !== rate || line.item !== "machine" || !per) {
      ignored++;
      continue;
    }
    total += units * per;
    const from = time(line.start);
    const to = time(line.end);
    if (from !== null) start = start === null ? from : Math.min(start, from);
    if (to !== null) end = end === null ? to : Math.max(end, to);
  }
  const quantity = unitsDecimal(total);
  return {
    rate,
    quantity,
    billedSeconds: ceilSeconds(quantity),
    usageStartedAt: start,
    usageEndedAt: end,
    ignored,
  };
}

/** Micro-dollars for `seconds` (a number or exact decimal string) at a price a minute, half-up. */
export const chargeMicros = (seconds: number | string, microsPerMinute: number) =>
  amountMicros(
    typeof seconds === "number" ? String(Math.max(0, seconds)) : seconds,
    microsPerMinute,
  );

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
    amountMicros: chargeMicros(usage.quantity, price.microsPerMinute),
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
