// What a provider's own file says about the limits on a workspace's account there, for the Router.
// The file only knows the provider's API. accounts.ts opens the connection, reuses readings and
// marks refused keys, and the Router compares the limits with the jobs it just sent.
import type { Backlog, ProviderHeld, ProviderRoom } from "@relayrunner/activity";
import type { RunStarters } from "../../ingest/job-starters.ts";
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import type { AccountRoom, SeenJob } from "../../routing/running-limits.ts";
import type { AdapterContext } from "../connections/billing/types.ts";

/** Why an account couldn't be read. */
export type Unreadable = "not_connected" | "token_rejected" | "read_failed";

/** The last reading of an account, or why there's none. */
export type AccountReading<Account> =
  | { ok: true; account: Account; readAt: number }
  | { ok: false; reason: Unreadable };

export interface ProviderLimits<Account> {
  /** How long one reading answers for every job, in milliseconds. */
  reuseMs: number;
  /** Asks the provider's API about the account. Throws ProviderAuthError when it refuses the key. */
  readAccount(ctx: LimitsContext): Promise<Account>;
  /** What that reading means for one job. Makes no requests, since it runs for every job. */
  limitsFor(account: Account, job: LimitedJob): AccountLimits;
  /** The plan the account is on, which is saved for when it can't be read. */
  planOf?(account: Account): string | null;
  /** The limits to assume without a reading. Left out, nothing holds the provider's jobs back. */
  withoutAccount?(why: Unreadable, lastPlan: string | null): AccountLimits;
}

export interface LimitsContext extends AdapterContext {
  /** A part of the account the limits can do without: null, and logged, when it can't be read. */
  optional<T>(part: Promise<T>): Promise<T | null>;
  /**
   * A part that rarely changes, such as the plan's limits: read again only every few minutes, and
   * kept while it can't be. `name` tells the provider's parts apart.
   */
  lasting<T>(name: string, read: () => Promise<T>): Promise<T>;
  /** The GitHub account the workspace is on. */
  githubAccount(): Promise<string | null>;
}

export interface LimitedJob {
  repo: string;
  label: string;
  /** Who started the run and this attempt. */
  starters?: RunStarters;
}

export interface AccountLimits {
  /** The provider wouldn't run the job at all for now, so the job never goes there. */
  held?: ProviderHeld;
  /** The provider would only queue the job, so it goes there when no other step takes it. */
  busy?: { backlog: Backlog } | { room: ProviderRoom };
  /** The room the account has. The job has to fit in all of it. */
  rooms?: AccountRoom[];
  /** The jobs the rooms' `used` and `freeUsd` already count, so the Router doesn't count them twice. */
  seen?: SeenJob[];
  freeMinutes?: MinutesUsage;
  /** The provider would run this job though its repo is public, where it refuses public repos by default. */
  takesPublicRepos?: boolean;
}

export interface KnownLimits extends AccountLimits {
  /** The provider couldn't be read just now, so these come from the last time it was. */
  old?: true;
}
