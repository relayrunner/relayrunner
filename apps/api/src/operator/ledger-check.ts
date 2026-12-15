/**
 * The daily ledger check: for each partner runner lease (runner_request) asked for on a day, do its
 * purchase, receipt and balance hold agree with each other and with GitHub's job? Posted to the ops
 * Slack with the digest, and served at GET /ops/ledger-check for any day. It reads every
 * workspace, so the synthetic team (relayrunner-synthetic) exercises it all day and a real
 * customer's mismatch shows up the same way.
 *
 * Problems it flags:
 * - stuck: a lease still requested, accepted or online after its day ended.
 * - no_purchase: the provider accepted the runner but no purchase was written.
 * - receipt_without_job / job_without_receipt: the purchase says the runner took its job (or
 *   didn't) and the receipt says otherwise.
 * - refused_with_receipt: a refused lease charged the workspace.
 * - meter_mismatch: the receipt and purchase billed different seconds.
 * - over_hold: the receipt charged more than its hold.
 * - hold_active / hold_not_settled / hold_settled_no_receipt: the hold's state doesn't match the
 *   lease's end.
 * - under_billed / over_billed: billed seconds shorter than GitHub's job, or more than 10 minutes
 *   longer.
 * - negative_balance: a workspace's credits minus receipts went below zero.
 */
import { and, gte, inArray, lt, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { createReplicaDb } from "../db/index.ts";
import { log } from "../log.ts";
import { digestPeriods, type Period } from "./operator-digest.ts";
import { esc, opsSlack, postToWebhook } from "./notify.ts";

// Billed time may run past GitHub's job by the runner's boot and cleanup, but not by this much.
const OVER_BILLED_SLACK_SECONDS = 10 * 60;
// GitHub's job times are seconds-rounded and the provider's clock differs from GitHub's.
const UNDER_BILLED_SLACK_SECONDS = 5;
const MAX_LISTED = 10;

export type LedgerProblemKind =
  | "stuck"
  | "no_purchase"
  | "receipt_without_job"
  | "job_without_receipt"
  | "refused_with_receipt"
  | "meter_mismatch"
  | "over_hold"
  | "hold_active"
  | "hold_not_settled"
  | "hold_settled_no_receipt"
  | "under_billed"
  | "over_billed"
  | "negative_balance";

export type LedgerProblem = {
  kind: LedgerProblemKind;
  workspaceId: string;
  requestId?: string;
  detail: string;
};

type Lease = Pick<
  typeof schema.runnerRequest.$inferSelect,
  "requestId" | "workspaceId" | "provider" | "state" | "refusal" | "jobId"
>;
type Purchase = Pick<
  typeof schema.purchase.$inferSelect,
  "requestId" | "billedSeconds" | "amountMicros" | "tookJob"
>;
type Receipt = Pick<
  typeof schema.receipt.$inferSelect,
  "requestId" | "billedSeconds" | "amountMicros" | "jobStartedAt" | "jobCompletedAt"
>;
type Hold = Pick<typeof schema.balanceHold.$inferSelect, "requestId" | "amountMicros" | "state">;

export type LedgerRows = {
  leases: Lease[];
  purchases: Purchase[];
  receipts: Receipt[];
  holds: Hold[];
  /** Credits minus receipts, all time, for each workspace with a lease that day. */
  balances: { workspaceId: string; micros: number }[];
};

export type ProviderTotals = {
  provider: string;
  leases: number;
  refused: number;
  tookJob: number;
  unused: number;
  receiptMicros: number;
  purchaseMicros: number;
};

export type LedgerCheck = {
  totals: ProviderTotals[];
  refusals: Record<string, number>;
  problems: LedgerProblem[];
};

/** Checks one day's leases against their purchases, receipts and holds. */
export function checkLedger(rows: LedgerRows): LedgerCheck {
  const purchases = new Map(rows.purchases.map((p) => [p.requestId, p]));
  const receipts = new Map(rows.receipts.map((r) => [r.requestId, r]));
  const holds = new Map(rows.holds.map((h) => [h.requestId, h]));
  const problems: LedgerProblem[] = [];
  const totals = new Map<string, ProviderTotals>();
  const refusals: Record<string, number> = {};

  for (const lease of rows.leases) {
    const { requestId, workspaceId } = lease;
    const flag = (kind: LedgerProblemKind, detail: string) =>
      problems.push({ kind, workspaceId, requestId, detail });
    const purchase = purchases.get(requestId);
    const receipt = receipts.get(requestId);
    const hold = holds.get(requestId);
    const total =
      totals.get(lease.provider) ??
      totals
        .set(lease.provider, {
          provider: lease.provider,
          leases: 0,
          refused: 0,
          tookJob: 0,
          unused: 0,
          receiptMicros: 0,
          purchaseMicros: 0,
        })
        .get(lease.provider)!;
    total.leases += 1;
    total.receiptMicros += receipt?.amountMicros ?? 0;
    total.purchaseMicros += purchase?.amountMicros ?? 0;

    if (lease.state === "refused") {
      total.refused += 1;
      const reason = lease.refusal ?? "unknown";
      refusals[reason] = (refusals[reason] ?? 0) + 1;
      if (receipt)
        flag(
          "refused_with_receipt",
          `refused (${reason}) but charged ${usd(receipt.amountMicros)}`,
        );
    } else if (
      lease.state === "requested" ||
      lease.state === "accepted" ||
      lease.state === "online"
    ) {
      flag("stuck", `still ${lease.state}`);
    } else if (!purchase) {
      flag("no_purchase", `${lease.state} with no purchase`);
    }

    if (purchase?.tookJob) total.tookJob += 1;
    else if (purchase) total.unused += 1;
    if (purchase?.tookJob && !receipt)
      flag("job_without_receipt", "took its job but has no receipt");
    if (purchase && !purchase.tookJob && receipt)
      flag("receipt_without_job", "charged for a runner that took no job");
    if (purchase && receipt && purchase.billedSeconds !== receipt.billedSeconds) {
      flag(
        "meter_mismatch",
        `receipt ${receipt.billedSeconds}s, purchase ${purchase.billedSeconds}s`,
      );
    }

    if (receipt && hold && receipt.amountMicros > hold.amountMicros) {
      flag(
        "over_hold",
        `charged ${usd(receipt.amountMicros)} over a ${usd(hold.amountMicros)} hold`,
      );
    }
    if (hold?.state === "active") flag("hold_active", `${usd(hold.amountMicros)} still held`);
    else if (receipt && hold && hold.state !== "settled")
      flag("hold_not_settled", `hold ${hold.state} though charged`);
    else if (!receipt && hold?.state === "settled")
      flag("hold_settled_no_receipt", "hold settled with no receipt");

    if (receipt?.jobStartedAt && receipt.jobCompletedAt) {
      const ran = Math.round(
        (receipt.jobCompletedAt.getTime() - receipt.jobStartedAt.getTime()) / 1000,
      );
      if (receipt.billedSeconds + UNDER_BILLED_SLACK_SECONDS < ran) {
        flag("under_billed", `billed ${receipt.billedSeconds}s for a ${ran}s job`);
      } else if (receipt.billedSeconds > ran + OVER_BILLED_SLACK_SECONDS) {
        flag("over_billed", `billed ${receipt.billedSeconds}s for a ${ran}s job`);
      }
    }
  }

  for (const { workspaceId, micros } of rows.balances) {
    if (micros < 0)
      problems.push({ kind: "negative_balance", workspaceId, detail: `balance ${usd(micros)}` });
  }

  return {
    totals: [...totals.values()].sort((a, b) => b.leases - a.leases),
    refusals,
    problems,
  };
}

function usd(micros: number) {
  return `${micros < 0 ? "-" : ""}$${(Math.abs(micros) / 1_000_000).toFixed(micros !== 0 && Math.abs(micros) < 10_000 ? 4 : 2)}`;
}

/** The rows for the leases asked for in `period`. */
export async function loadLedgerRows(db: Db, period: Period): Promise<LedgerRows> {
  const r = schema.runnerRequest;
  const leases = await db
    .select({
      requestId: r.requestId,
      workspaceId: r.workspaceId,
      provider: r.provider,
      state: r.state,
      refusal: r.refusal,
      jobId: r.jobId,
    })
    .from(r)
    .where(and(gte(r.requestedAt, period.since), lt(r.requestedAt, period.until)));
  if (leases.length === 0) return { leases, purchases: [], receipts: [], holds: [], balances: [] };

  // D1 caps bound parameters per query, so look up by request id in chunks.
  const ids = leases.map((l) => l.requestId);
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 90) chunks.push(ids.slice(i, i + 90));
  const each = async <T>(read: (chunk: string[]) => Promise<T[]>) =>
    (await Promise.all(chunks.map(read))).flat();

  const workspaces = [...new Set(leases.map((l) => l.workspaceId))];
  const [purchases, receipts, holds, credits, charged] = await Promise.all([
    each((chunk) =>
      db
        .select({
          requestId: schema.purchase.requestId,
          billedSeconds: schema.purchase.billedSeconds,
          amountMicros: schema.purchase.amountMicros,
          tookJob: schema.purchase.tookJob,
        })
        .from(schema.purchase)
        .where(inArray(schema.purchase.requestId, chunk)),
    ),
    each((chunk) =>
      db
        .select({
          requestId: schema.receipt.requestId,
          billedSeconds: schema.receipt.billedSeconds,
          amountMicros: schema.receipt.amountMicros,
          jobStartedAt: schema.receipt.jobStartedAt,
          jobCompletedAt: schema.receipt.jobCompletedAt,
        })
        .from(schema.receipt)
        .where(inArray(schema.receipt.requestId, chunk)),
    ),
    each((chunk) =>
      db
        .select({
          requestId: schema.balanceHold.requestId,
          amountMicros: schema.balanceHold.amountMicros,
          state: schema.balanceHold.state,
        })
        .from(schema.balanceHold)
        .where(inArray(schema.balanceHold.requestId, chunk)),
    ),
    db
      .select({
        workspaceId: schema.balanceCredit.workspaceId,
        micros: sql<number>`sum(${schema.balanceCredit.amountMicros})`,
      })
      .from(schema.balanceCredit)
      .where(inArray(schema.balanceCredit.workspaceId, workspaces))
      .groupBy(schema.balanceCredit.workspaceId),
    db
      .select({
        workspaceId: schema.receipt.workspaceId,
        micros: sql<number>`sum(${schema.receipt.amountMicros})`,
      })
      .from(schema.receipt)
      .where(inArray(schema.receipt.workspaceId, workspaces))
      .groupBy(schema.receipt.workspaceId),
  ]);
  const balance = new Map(workspaces.map((id) => [id, 0]));
  for (const c of credits)
    balance.set(c.workspaceId, (balance.get(c.workspaceId) ?? 0) + Number(c.micros));
  for (const c of charged)
    balance.set(c.workspaceId, (balance.get(c.workspaceId) ?? 0) - Number(c.micros));
  return {
    leases,
    purchases,
    receipts,
    holds,
    balances: [...balance].map(([workspaceId, micros]) => ({ workspaceId, micros })),
  };
}

/** The check for `period`, with workspace names for its problems. */
export async function ledgerCheckFor(db: Db, period: Period) {
  const check = checkLedger(await loadLedgerRows(db, period));
  const ids = [...new Set(check.problems.map((p) => p.workspaceId))];
  const names = ids.length
    ? await db
        .select({ id: schema.workspace.id, name: schema.workspace.name })
        .from(schema.workspace)
        .where(inArray(schema.workspace.id, ids))
    : [];
  const nameOf = new Map(names.map((w) => [w.id, w.name]));
  return {
    since: period.since.toISOString(),
    until: period.until.toISOString(),
    ...check,
    problems: check.problems.map((p) => ({
      ...p,
      workspace: nameOf.get(p.workspaceId) ?? p.workspaceId,
    })),
  };
}

export type LedgerReport = Awaited<ReturnType<typeof ledgerCheckFor>>;

/** The Slack text for a report. */
export function formatLedgerCheck(report: LedgerReport): string {
  const day = report.since.slice(0, 10);
  if (report.totals.length === 0) return `*Ledger check ${day}*: no partner runner leases.`;
  const lines = [
    `*Ledger check ${day}*${report.problems.length ? ` · ${report.problems.length} problem(s)` : " · all consistent"}`,
  ];
  for (const t of report.totals) {
    lines.push(
      `• ${esc(t.provider)}: ${t.leases} leases, ${t.tookJob} took a job, ${t.unused} unused, ${t.refused} refused · charged ${usd(t.receiptMicros)}, cost ${usd(t.purchaseMicros)}`,
    );
  }
  const refusals = Object.entries(report.refusals);
  if (refusals.length)
    lines.push(`Refusals: ${refusals.map(([k, n]) => `${esc(k)} ${n}`).join(", ")}`);
  const byKind = new Map<string, number>();
  for (const p of report.problems) byKind.set(p.kind, (byKind.get(p.kind) ?? 0) + 1);
  if (byKind.size) lines.push(`Problems: ${[...byKind].map(([k, n]) => `${k} ${n}`).join(", ")}`);
  for (const p of report.problems.slice(0, MAX_LISTED)) {
    lines.push(
      `  ↳ ${p.kind} · ${esc(p.workspace)}${p.requestId ? ` · \`${esc(p.requestId)}\`` : ""} · ${esc(p.detail)}`,
    );
  }
  if (report.problems.length > MAX_LISTED)
    lines.push(`  …and ${report.problems.length - MAX_LISTED} more (GET /ops/ledger-check)`);
  return lines.join("\n");
}

/** The daily cron's entry: posts yesterday's check when there were leases. Never throws. */
export async function sendLedgerCheck(env: Env, at = new Date(), fetcher: typeof fetch = fetch) {
  const url = opsSlack(env, "digest");
  if (!url) return false;
  try {
    const report = await ledgerCheckFor(createReplicaDb(env.DB), digestPeriods(at).day);
    if (report.totals.length === 0) return false;
    await postToWebhook(url, formatLedgerCheck(report), fetcher);
    return true;
  } catch (error) {
    log.error("operator.ledger_check_failed", "ledger check not sent", { error });
    return false;
  }
}
