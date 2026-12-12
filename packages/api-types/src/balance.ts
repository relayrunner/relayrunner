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
