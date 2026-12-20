// Operator pages: runner prices (apps/api/src/routes/admin-prices.ts) and workspace deletes
// (apps/api/src/operator/admin-delete.ts).

export interface AdminPriceRow {
  /** Null for a base-list row, which changes in code. */
  id: string | null;
  usd: number;
  from: string;
  source: string | null;
  createdBy: string | null;
}

export interface AdminRate {
  provider: string;
  rate: string;
  /** What a minute is per: one vCPU, or the whole runner. */
  per: "vcpu" | "runner";
  /** USD for a minute today. */
  current: number | null;
  /** Oldest first. */
  rows: AdminPriceRow[];
}

/** A price the daily check found, waiting for an operator. */
export interface PendingPrice {
  id: string;
  provider: string;
  rate: string;
  per: "vcpu" | "runner";
  usd: number;
  from: string;
  source: string | null;
  /** What jobs are priced at on that day now. */
  current: number | null;
  /**
   * Whether it held a price file's read, which approving puts in force. Otherwise it only says a
   * page or version 1 file differs from our copy, which a PR to the copy fixes.
   */
  held: boolean;
}

/** The price check's last run on one provider's page. */
export interface PriceCheckStatus {
  provider: string;
  checkedAt: string;
  error: string | null;
}

export type DeletedWorkspace = {
  id: string;
  name: string;
  machines: number;
  /** Accounts the App was uninstalled from. */
  uninstalled: string[];
  /**
   * Accounts forgotten but still installed (uninstallGitHubApp was off). GitHub's next
   * installation webhook, or the installer's next visit to the Setup URL, makes them again.
   */
  forgotten: string[];
};
