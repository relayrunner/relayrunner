import type { UsageMethod } from "@relayrunner/providers/catalog";

/** GET /api/balance: the workspace's balance and the top-up range. */
export interface Balance {
  /** Millionths of a US dollar: top-ups minus partner runner charges. */
  balanceMicros: number;
  /** Millionths of a US dollar set aside for partner runners that haven't finished yet. */
  heldMicros: number;
  /** What a new runner can use: the balance minus what's held. */
  spendableMicros: number;
  /**
   * Partner providers whose hold the spendable balance doesn't cover right now, so the Router
   * skips their steps.
   */
  lowFor: string[];
  /** The smallest and largest top-up, in whole US dollars. */
  minTopUpUsd: number;
  maxTopUpUsd: number;
  autoTopUp: AutoTopUp;
}

/** Refilling the balance from a saved card when it runs low. */
export interface AutoTopUp {
  enabled: boolean;
  /** A refill runs when the spendable balance falls below this, in whole US dollars. */
  thresholdUsd: number;
  /** How much each refill adds, in whole US dollars. */
  amountUsd: number;
  /** The highest threshold, in whole US dollars. */
  maxThresholdUsd: number;
  /** The card refills charge, or null when none is saved. */
  card: { brand: string; last4: string; expMonth: number; expYear: number } | null;
  /**
   * Why auto top-up turned itself off. `declined` and `action_required` (the bank asked the
   * cardholder to confirm the payment) are the last refill's; `reversed` is a balance payment that
   * was refunded or disputed.
   */
  failure: {
    kind: "declined" | "action_required" | "reversed";
    message: string;
    at: string;
  } | null;
  /** Refills charged this UTC month, and the most a month allows, in whole US dollars. */
  monthUsd: number;
  monthMaxUsd: number;
}

/** The run a charge's runner was asked for, so the dashboard can open it. */
export interface BalanceChargeRun {
  repositoryId: number;
  /** owner/name. */
  repository: string;
  runId: number;
  runAttempt: number;
  /** GitHub's id for the job the runner took, when its webhook named it. */
  jobId: number | null;
  /** The job's name, when RelayRunner saw the job. */
  jobName: string | null;
}

interface LedgerEntryBase {
  /** The credit's id for a top-up, the runner request's id for a charge, its own for an adjustment. */
  id: string;
  /** When the money went on or came off the balance (ISO). */
  createdAt: string;
  /**
   * Millionths of a US dollar, signed: above zero for a top-up, zero or below for a charge, either
   * for an adjustment.
   */
  amountMicros: number;
  /** The balance once this entry and every one before it counted, in millionths of a US dollar. */
  balanceAfterMicros: number;
}

/** Money added to the balance: a member's payment, or credit from RelayRunner. */
export interface LedgerTopUp extends LedgerEntryBase {
  kind: "top-up";
  /** Charged to the saved card by auto top-up, with nobody present. */
  auto: boolean;
  /** Credit RelayRunner gave, such as an operator's grant, rather than a payment. */
  granted: boolean;
  /** Who paid, or null when their account is gone, it was an auto top-up, or it was granted. */
  createdBy: { name: string; image: string | null } | null;
}

/** What one partner runner cost: one receipt, priced from the provider's own usage report. */
export interface LedgerCharge extends LedgerEntryBase {
  kind: "charge";
  provider: string;
  /**
   * The machine, as the listed price it was charged at names it, such as linux-x64-2cpu-8gib. Null
   * for a charge with no listed price linked.
   */
  machine: string | null;
  /** Millionths of a US dollar a minute, at the listed price the runner was charged at. */
  microsPerMinute: number;
  /** How long the provider billed the runner for. */
  billedSeconds: number;
  /** Null when the runner's request is gone. */
  run: BalanceChargeRun | null;
}

/**
 * A payment's refund or dispute taking its money off the balance, or a won dispute putting it back.
 */
export interface LedgerAdjustment extends LedgerEntryBase {
  kind: "adjustment";
  reason: "refund" | "dispute" | "dispute_won";
}

export type LedgerEntry = LedgerTopUp | LedgerCharge | LedgerAdjustment;

/**
 * Money set aside for one partner runner that hasn't finished: its charge comes off the balance
 * once the provider reports the runner's usage, and never comes to more than this.
 */
export interface LedgerHold {
  /** The runner request's id, or the route's when GitHub hasn't queued the job yet. */
  id: string;
  /** When it was set aside (ISO). */
  createdAt: string;
  /** Millionths of a US dollar. */
  amountMicros: number;
  provider: string;
  /** Null until RelayRunner asks the provider for the runner. */
  run: BalanceChargeRun | null;
}

/** GET /api/balance/ledger: a page of the workspace's top-ups and charges, newest first. */
export interface BalanceLedger {
  /** Active holds, newest first, on the first page only. */
  held: LedgerHold[];
  entries: LedgerEntry[];
  /** Pass as `before` for the next page; null on the last one. */
  next: string | null;
}

/** One provider's spend through one usage method in the month. */
export interface SpendRow {
  provider: string;
  method: UsageMethod;
  jobs: number;
  /** Millionths of a US dollar the workspace paid, after included minutes. */
  costMicros: number;
}

/** GET /api/balance/spend: what the workspace's provider jobs cost in a UTC month. */
export interface SpendMonth {
  /** YYYY-MM. */
  month: string;
  /** The months it can ask for, newest first. */
  months: string[];
  /** Millionths of a US dollar, by usage method. */
  totals: Record<UsageMethod, number>;
  /** Highest spend first. */
  rows: SpendRow[];
}
