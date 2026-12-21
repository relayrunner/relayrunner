// A workspace's balance as one list: its top-ups (balance_credit), its charges for partner runners
// (receipt) and its refunds and disputes (balance_adjustment, src/reversals.ts), newest first, each with the balance once it counted. Neither table changes
// after a row is written, so a page is read from both tables and merged here, and the running
// balance comes from one sum over everything at or before the page's newest entry. Active holds
// (src/holds.ts) come on the first page, apart from the entries: they aren't on the balance yet.
import type {
  BalanceLedger,
  LedgerAdjustment,
  LedgerCharge,
  LedgerEntry,
  LedgerHold,
  LedgerTopUp,
} from "@relayrunner/api-types";
import { and, desc, eq, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { isGranted } from "./operator/grant-credit.ts";
import { schema, type Db } from "./db/index.ts";

/** Entries on one page of the Balance page. */
const LEDGER_PAGE = 25;
/** The most active holds the first page lists. */
const HELD_LIMIT = 50;

type Kind = LedgerEntry["kind"];

/**
 * Breaks ties between entries written in the same millisecond, after the time and before the id,
 * so the order is total across the tables. Higher sorts newer.
 */
const RANK: Record<Kind, number> = { charge: 0, "top-up": 1, adjustment: 2 };

/** Where an entry sits in the ledger. Newest first is (createdAt, kind's rank, id), descending. */
export interface LedgerKey {
  createdAt: number;
  kind: Kind;
  id: string;
}

/** An entry before its running balance is known. */
export type UnbalancedEntry<T = LedgerEntry> = T extends LedgerEntry
  ? Omit<T, "balanceAfterMicros">
  : never;

export const keyOf = (entry: UnbalancedEntry): LedgerKey => ({
  createdAt: Date.parse(entry.createdAt),
  kind: entry.kind,
  id: entry.id,
});

/** Below zero when `a` is older than `b`. SQLite compares text bytewise, as `<` does here. */
export function compareKeys(a: LedgerKey, b: LedgerKey): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.kind !== b.kind) return RANK[a.kind] - RANK[b.kind];
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The `before` value for the page after `key`: `<created at ms>.<kind>.<id>`. */
export const formatLedgerCursor = (key: LedgerKey) => `${key.createdAt}.${key.kind}.${key.id}`;

/** A `before` value read back, or null when it isn't one formatLedgerCursor wrote. */
export function parseLedgerCursor(value: string): LedgerKey | null {
  const match = /^(\d{1,15})\.(top-up|charge|adjustment)\.([\w-]{1,100})$/.exec(value);
  return match ? { createdAt: Number(match[1]), kind: match[2] as Kind, id: match[3]! } : null;
}

/**
 * The newest `limit` entries of lists that are each newest first, and whether more follow. Each
 * list holds up to `limit + 1` rows, so an entry left over in any means another page.
 */
export function mergeNewestFirst(
  lists: UnbalancedEntry[][],
  limit: number,
): { page: UnbalancedEntry[]; more: boolean } {
  const all = lists.flat().sort((x, y) => compareKeys(keyOf(y), keyOf(x)));
  return { page: all.slice(0, limit), more: all.length > limit };
}

/**
 * Each entry with the balance once it counted, from the balance after the first (newest) one: each
 * older entry's balance is the one above it minus that newer entry's amount.
 */
export function withRunningBalance(
  page: UnbalancedEntry[],
  balanceAfterFirst: number,
): LedgerEntry[] {
  let balance = balanceAfterFirst;
  return page.map((entry) => {
    const balanced = { ...entry, balanceAfterMicros: balance } as LedgerEntry;
    balance -= entry.amountMicros;
    return balanced;
  });
}

/**
 * Rows of one table that sit before `key` in the ledger (or at it, when `inclusive`). The table's
 * own kind decides how a row written in the same millisecond as `key` compares.
 */
function beforeKey(
  createdAt: SQLiteColumn,
  id: SQLiteColumn,
  kind: Kind,
  key: LedgerKey,
  inclusive: boolean,
): SQL | undefined {
  const at = new Date(key.createdAt);
  if (RANK[kind] < RANK[key.kind]) return lte(createdAt, at);
  if (RANK[kind] > RANK[key.kind]) return lt(createdAt, at);
  return or(
    lt(createdAt, at),
    and(eq(createdAt, at), inclusive ? lte(id, key.id) : lt(id, key.id)),
  );
}

async function topUpRows(
  db: Db,
  workspaceId: string,
  before: LedgerKey | null,
  limit: number,
): Promise<UnbalancedEntry<LedgerTopUp>[]> {
  const credit = schema.balanceCredit;
  const rows = await db
    .select({
      id: credit.id,
      amountMicros: credit.amountMicros,
      createdAt: credit.createdAt,
      source: credit.source,
      name: schema.user.name,
      image: schema.user.image,
    })
    .from(credit)
    .leftJoin(schema.user, eq(schema.user.id, credit.createdBy))
    .where(
      and(
        eq(credit.workspaceId, workspaceId),
        before ? beforeKey(credit.createdAt, credit.id, "top-up", before, false) : undefined,
      ),
    )
    .orderBy(desc(credit.createdAt), desc(credit.id))
    .limit(limit);
  return rows.map((row) => ({
    kind: "top-up",
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    amountMicros: row.amountMicros,
    auto: row.source === "auto_top_up",
    granted: isGranted(row.source),
    // A grant's operator stays out of the workspace's own ledger.
    createdBy:
      row.name === null || isGranted(row.source) ? null : { name: row.name, image: row.image },
  }));
}

async function adjustmentRows(
  db: Db,
  workspaceId: string,
  before: LedgerKey | null,
  limit: number,
): Promise<UnbalancedEntry<LedgerAdjustment>[]> {
  const adjustment = schema.balanceAdjustment;
  const rows = await db
    .select({
      id: adjustment.id,
      amountMicros: adjustment.amountMicros,
      reason: adjustment.reason,
      createdAt: adjustment.createdAt,
    })
    .from(adjustment)
    .where(
      and(
        eq(adjustment.workspaceId, workspaceId),
        before
          ? beforeKey(adjustment.createdAt, adjustment.id, "adjustment", before, false)
          : undefined,
      ),
    )
    .orderBy(desc(adjustment.createdAt), desc(adjustment.id))
    .limit(limit);
  return rows.map((row) => ({
    kind: "adjustment",
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    amountMicros: row.amountMicros,
    reason: row.reason,
  }));
}

/** Each charge names the run its runner was asked for, and the job's name when RelayRunner saw it. */
async function chargeRows(
  db: Db,
  workspaceId: string,
  before: LedgerKey | null,
  limit: number,
): Promise<UnbalancedEntry<LedgerCharge>[]> {
  const receipt = schema.receipt;
  const request = schema.runnerRequest;
  const job = schema.workflowJob;
  const listed = schema.providerListedPrice;
  const rows = await db
    .select({
      requestId: receipt.requestId,
      createdAt: receipt.createdAt,
      provider: receipt.provider,
      machine: listed.priceKey,
      microsPerMinute: receipt.microsPerMinute,
      billedSeconds: receipt.billedSeconds,
      amountMicros: receipt.amountMicros,
      jobId: receipt.jobId,
      repositoryId: request.repositoryId,
      repository: request.repo,
      runId: request.runId,
      runAttempt: request.runAttempt,
      jobName: job.name,
    })
    .from(receipt)
    .leftJoin(request, eq(request.requestId, receipt.requestId))
    .leftJoin(job, eq(job.id, receipt.jobId))
    .leftJoin(listed, eq(listed.id, receipt.listedPriceId))
    .where(
      and(
        eq(receipt.workspaceId, workspaceId),
        before
          ? beforeKey(receipt.createdAt, receipt.requestId, "charge", before, false)
          : undefined,
      ),
    )
    .orderBy(desc(receipt.createdAt), desc(receipt.requestId))
    .limit(limit);
  return rows.map((row) => ({
    kind: "charge",
    id: row.requestId,
    createdAt: row.createdAt.toISOString(),
    // A charge takes from the balance. `0 -` keeps a free charge at 0 rather than -0.
    amountMicros: 0 - row.amountMicros,
    provider: row.provider,
    machine: row.machine,
    microsPerMinute: row.microsPerMinute,
    billedSeconds: row.billedSeconds,
    run:
      row.repositoryId === null || row.repository === null || row.runId === null
        ? null
        : {
            repositoryId: row.repositoryId,
            repository: row.repository,
            runId: row.runId,
            runAttempt: row.runAttempt ?? 1,
            jobId: row.jobId,
            jobName: row.jobName,
          },
  }));
}

/**
 * The workspace's active holds, newest first. A hold placed when the Router routed a job has no
 * runner request until GitHub queues the job, so it names no run yet.
 */
export async function heldRows(db: Db, workspaceId: string): Promise<LedgerHold[]> {
  const hold = schema.balanceHold;
  const request = schema.runnerRequest;
  const job = schema.workflowJob;
  const rows = await db
    .select({
      id: hold.holdId,
      createdAt: hold.createdAt,
      amountMicros: hold.amountMicros,
      provider: hold.provider,
      repositoryId: request.repositoryId,
      repository: request.repo,
      runId: request.runId,
      runAttempt: request.runAttempt,
      jobId: request.jobId,
      jobName: job.name,
    })
    .from(hold)
    .leftJoin(request, eq(request.requestId, hold.requestId))
    .leftJoin(job, eq(job.id, request.jobId))
    .where(and(eq(hold.workspaceId, workspaceId), eq(hold.state, "active")))
    .orderBy(desc(hold.createdAt), desc(hold.holdId))
    .limit(HELD_LIMIT);
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    amountMicros: row.amountMicros,
    provider: row.provider,
    run:
      row.repositoryId === null || row.repository === null || row.runId === null
        ? null
        : {
            repositoryId: row.repositoryId,
            repository: row.repository,
            runId: row.runId,
            runAttempt: row.runAttempt ?? 1,
            jobId: row.jobId,
            jobName: row.jobName,
          },
  }));
}

/** The balance once every entry up to and including `key` counted. */
async function balanceThrough(db: Db, workspaceId: string, key: LedgerKey): Promise<number> {
  const credit = schema.balanceCredit;
  const receipt = schema.receipt;
  const adjustment = schema.balanceAdjustment;
  const [[credits], [charges], [adjustments]] = await Promise.all([
    db
      .select({ total: sql<number>`coalesce(sum(${credit.amountMicros}), 0)` })
      .from(credit)
      .where(
        and(
          eq(credit.workspaceId, workspaceId),
          beforeKey(credit.createdAt, credit.id, "top-up", key, true),
        ),
      ),
    db
      .select({ total: sql<number>`coalesce(sum(${receipt.amountMicros}), 0)` })
      .from(receipt)
      .where(
        and(
          eq(receipt.workspaceId, workspaceId),
          beforeKey(receipt.createdAt, receipt.requestId, "charge", key, true),
        ),
      ),
    db
      .select({ total: sql<number>`coalesce(sum(${adjustment.amountMicros}), 0)` })
      .from(adjustment)
      .where(
        and(
          eq(adjustment.workspaceId, workspaceId),
          beforeKey(adjustment.createdAt, adjustment.id, "adjustment", key, true),
        ),
      ),
  ]);
  return (credits?.total ?? 0) - (charges?.total ?? 0) + (adjustments?.total ?? 0);
}

/**
 * A page of the workspace's top-ups, charges and adjustments, newest first, after `before` (the last entry of
 * the page before). Paging by (time, kind, id) keeps an entry written while someone pages from
 * showing twice. The running balance is summed through the page's newest entry, after the page is
 * read, so a charge that lands in between can't put the two out of step.
 */
export async function readLedger(
  db: Db,
  workspaceId: string,
  before: LedgerKey | null,
  limit = LEDGER_PAGE,
): Promise<BalanceLedger> {
  // One more than a page from each table, to tell whether another page follows.
  const [topUps, charges, adjustments, held] = await Promise.all([
    topUpRows(db, workspaceId, before, limit + 1),
    chargeRows(db, workspaceId, before, limit + 1),
    adjustmentRows(db, workspaceId, before, limit + 1),
    before ? [] : heldRows(db, workspaceId),
  ]);
  const { page, more } = mergeNewestFirst([topUps, charges, adjustments], limit);
  const first = page[0];
  if (!first) return { held, entries: [], next: null };
  const entries = withRunningBalance(page, await balanceThrough(db, workspaceId, keyOf(first)));
  return { held, entries, next: more ? formatLedgerCursor(keyOf(page.at(-1)!)) : null };
}
