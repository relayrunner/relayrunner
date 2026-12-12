/** One top-up on a workspace's balance. */
export interface BalanceTopUp {
  id: string;
  /** Millionths of a US dollar. */
  amountMicros: number;
  /** When it was credited (ISO). */
  createdAt: string;
  /** Who made it, or null when their account is gone. */
  createdBy: { name: string; image: string | null } | null;
}

/** GET /api/balance: the workspace's balance, its top-ups (newest first) and the top-up range. */
export interface Balance {
  /** Millionths of a US dollar: top-ups minus partner runner charges. Can be below zero. */
  balanceMicros: number;
  topUps: BalanceTopUp[];
  /** The smallest and largest top-up, in whole US dollars. */
  minTopUpUsd: number;
  maxTopUpUsd: number;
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

/** What one partner runner cost: one receipt, priced from the provider's own usage report. */
export interface BalanceCharge {
  /** The runner request it pays for. */
  id: string;
  /** When the provider's usage turned final and the charge was made (ISO). */
  createdAt: string;
  provider: string;
  /** The provider's rate id, such as mock-2vcpu-linux. */
  rate: string;
  /** Millionths of a US dollar a minute, at the rate's price on the day the runner started. */
  microsPerMinute: number;
  /** How long the provider billed the runner for. */
  billedSeconds: number;
  /** Millionths of a US dollar. */
  amountMicros: number;
  /** Null when the runner's request is gone. */
  run: BalanceChargeRun | null;
}

/** GET /api/balance/charges: a page of the workspace's charges, newest first. */
export interface BalanceCharges {
  charges: BalanceCharge[];
  /** Pass as `before` for the next page; null on the last one. */
  next: string | null;
}
