// Boat's plan, for the Router's Boat step. Everything comes from one `GET /api/v1/limits`, read
// with the workspace's Boat connection (Settings › Providers, by key or "Sign in with boat") and
// reused for READING_TTL_MS:
//
// - Job starts (#672). Boat's plans cap how many jobs start per minute, hour and day, and a job
//   past an hour or day cap sits "Paused by plan limit" until someone re-runs it, so the step
//   passes the job on instead once one of those windows has no starts left. At a full minute
//   window Boat's GitHub App waits and retries every 15 seconds, so the job starts within the
//   minute anyway (docs.boat.dev/limits). Paid extra starts aren't used.
// - Included VM time. Each plan includes its fee's worth of VM time a period (`planIncluded`, in
//   hours of a `default` machine), shared with Boat sandboxes. A step with a minutes limit
//   (`limit.percent`) passes jobs on once that share of it is used.
// - Whether Boat would start a job at all (`canStart`): a suspended account, or nothing left to
//   pay with, would leave the job waiting, so the step passes it on.
//
// The wallet read is the one the workspace's own GitHub account's jobs bill: Boat's CI app links
// each install to an organization's wallet or the personal one (`GET /ci`).
//
// Without a connection (the provider page's Connection tab), with a key Boat refuses, or when the
// read fails, the step takes the job as it always has: a missing number shouldn't stall CI.
import type { ProviderHeld, StartLimit, StartWindow } from "@relayrunner/activity";
import { BOAT_INCLUDED_MINUTE_USD, FREE_MINUTES } from "@relayrunner/runner-order";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { type BoatAccount, boatAccount, boatCiInstalls, type StartsLeft } from "./billing/boat.ts";
import { type AdapterContext, ProviderAuthError } from "./billing/index.ts";
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import { cycleStart } from "../minutes/actions-billing.ts";
import { connectionBearer, type OAuthEnv } from "./boat-oauth.ts";
import { workspaceLogin } from "../../github/installations.ts";
import { log } from "../../log.ts";

// The windows whose full cap pauses a job, shortest first.
export const PAUSING_WINDOWS: readonly StartWindow[] = ["hour", "day"];

/** Why a workspace's Boat plan can't be read. */
export type BoatReadFailure = "not_connected" | "token_rejected" | "read_failed";

export type BoatReading =
  | { ok: true; account: BoatAccount; accountLogin: string; readAt: number }
  | { ok: false; reason: BoatReadFailure };

/**
 * The wallet `login`'s jobs bill: the Boat organization its CI install links to, `personal`, or
 * null (the token's active wallet) when Boat's app isn't on that account.
 */
export async function boatWallet(ctx: AdapterContext, login: string | null) {
  if (!login) return null;
  const [install] = await boatCiInstalls(ctx, login);
  return install ? (install.teamId ?? "personal") : null;
}

export type WalletLookup = (ctx: AdapterContext, login: string | null) => Promise<string | null>;

/** Read the workspace's Boat plan with its connection. Never throws. */
export async function readBoatAccount(
  env: OAuthEnv,
  db: Db,
  workspaceId: string,
  {
    fetcher = fetch,
    wallet = boatWallet,
    now = new Date(),
  }: { fetcher?: typeof fetch; wallet?: WalletLookup; now?: Date } = {},
): Promise<BoatReading> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "boat"));
  const [[connection], login] = await Promise.all([
    db
      .select({ token: connections.token, failure: connections.failure })
      .from(connections)
      .where(key)
      .limit(1),
    workspaceLogin(db, workspaceId),
  ]);
  if (!connection) return { ok: false, reason: "not_connected" };
  // A refused key stays refused until someone connects again, which clears the failure.
  if (connection.failure === "token_rejected") return { ok: false, reason: "token_rejected" };
  try {
    const token = await connectionBearer(env, db, workspaceId, "boat", connection.token, fetcher);
    const ctx = { token, options: {}, fetch: fetcher };
    // An install Boat can't list just now still leaves the active wallet to read.
    const org = await wallet(ctx, login).catch((error: unknown) => {
      if (error instanceof ProviderAuthError) throw error;
      return null;
    });
    const account = await boatAccount(ctx, org);
    return { ok: true, account, accountLogin: login ?? "", readAt: now.getTime() };
  } catch (error) {
    log.warn("provider.boat_limits_unreadable", "boat limits unreadable", { workspaceId, error });
    if (error instanceof ProviderAuthError) {
      // The provider page's Connection tab then says the connection stopped working.
      await db
        .update(connections)
        .set({
          failure: "token_rejected",
          error: errorMessage(error).slice(0, 500),
          failedAt: now,
        })
        .where(key);
      return { ok: false, reason: "token_rejected" };
    }
    return { ok: false, reason: "read_failed" };
  }
}

/**
 * `read` with the workspace's Boat connection, or null when there's none, its key was refused, or
 * the read fails. A key Boat refuses is marked so, and the provider page's Connection tab then says
 * it stopped working.
 */
export async function readWithBoat<T>(
  env: OAuthEnv,
  db: Db,
  workspaceId: string,
  what: "ci" | "limits",
  read: (ctx: AdapterContext) => Promise<T>,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<T | null> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "boat"));
  const [connection] = await db
    .select({ token: connections.token, failure: connections.failure })
    .from(connections)
    .where(key)
    .limit(1);
  // A refused key stays refused until someone pastes a new one, which clears the failure.
  if (!connection || connection.failure === "token_rejected") return null;
  try {
    const token = await connectionBearer(env, db, workspaceId, "boat", connection.token, fetcher);
    return await read({ token, options: {}, fetch: fetcher });
  } catch (error) {
    log.warn(`provider.boat_${what}_unreadable` as const, `boat ${what} unreadable`, {
      workspaceId,
      error,
    });
    if (error instanceof ProviderAuthError)
      await db
        .update(connections)
        .set({
          failure: "token_rejected",
          error: errorMessage(error).slice(0, 500),
          failedAt: now,
        })
        .where(key);
    return null;
  }
}

/**
 * The first window with no starts left once `taken` more jobs have gone to Boat since the reading,
 * or null when every window has room (or Boat didn't say).
 */
export function ranOutOfStarts(starts: StartsLeft | null, taken = 0): StartLimit | null {
  if (!starts) return null;
  for (const window of PAUSING_WINDOWS) {
    const left = starts[window];
    if (left && left.remaining - taken <= 0) return { window, limit: left.limit };
  }
  return null;
}

/** The included VM time as a minutes limit reads it, or null when Boat didn't say. */
export function boatMinutes(reading: BoatReading | null): MinutesUsage | null {
  if (!reading?.ok || !reading.account.included) return null;
  const { hours, hoursLeft } = reading.account.included;
  return {
    status: "ok",
    accountLogin: reading.accountLogin,
    quotaMinutes: hours * 60,
    usedMinutes: Math.max(0, hours - hoursLeft) * 60,
    // A live reading: no billing lag to leave runway for.
    burnRatePerHour: null,
  };
}

/** Why Boat wouldn't start a job now, or null when it would (or can't be read). */
export function boatHeld(reading: BoatReading | null): ProviderHeld | null {
  if (!reading?.ok) return null;
  const { billingStatus, canStart, included, walletUsd } = reading.account;
  if (billingStatus === "suspended") return { reason: "account_suspended" };
  if (canStart) return null;
  // Past the included time with nothing in the wallet to pay for more.
  if (included && included.hoursLeft <= 0 && walletUsd !== null && walletUsd <= 0)
    return { reason: "out_of_credit" };
  return { reason: "account_held" };
}

// How long a reading is reused. Short, since the start windows roll; the jobs the Router sends to
// Boat meanwhile are counted against it (BoatBudget.took).
export const READING_TTL_MS = 10_000;

/** How long the wallet a workspace's jobs bill is reused: it only changes when Boat's app is moved. */
export const WALLET_TTL_MS = 10 * 60_000;

/**
 * One workspace's Boat reading, reused for READING_TTL_MS, with the jobs sent to Boat since it was
 * read, so a burst of jobs inside one reading can't use more starts than it had left. A failed
 * read is tried again on the next job.
 */
export class BoatBudget {
  private current: { at: number; reading: Promise<BoatReading>; taken: number } | undefined;

  constructor(private ttl = READING_TTL_MS) {}

  async read(read: () => Promise<BoatReading>, now = Date.now()) {
    if (!this.current || now - this.current.at >= this.ttl) {
      const failed: BoatReading = { ok: false, reason: "read_failed" };
      this.current = { at: now, reading: read().catch(() => failed), taken: 0 };
    }
    const current = this.current;
    const reading = await current.reading;
    if (!reading.ok && reading.reason === "read_failed" && this.current === current)
      this.current = undefined;
    return { reading, taken: current.taken };
  }

  /** The window with no starts left, if any. */
  async starts(read: () => Promise<BoatReading>, now = Date.now()) {
    const { reading, taken } = await this.read(read, now);
    return ranOutOfStarts(reading.ok ? reading.account.starts : null, taken);
  }

  /** A job went to Boat: one fewer start in the current reading. */
  took() {
    if (this.current) this.current.taken++;
  }
}

/** The dashboard's view: the included time in the same shape as Blacksmith's free minutes. */
export interface BoatMinutesView {
  status: "ok" | "not_available";
  reason: BoatReadFailure | "no_free_minutes" | null;
  accountLogin: string;
  quotaMinutes: number;
  usedMinutes: number;
  burnRatePerHour: null;
  cycleStart: string;
  /** When the included time resets, when Boat says. */
  resetsAt: string | null;
  syncedAt: string | null;
  held: ProviderHeld["reason"] | null;
  /** Boat's plan key, such as box_20, and its monthly fee. */
  plan: string | null;
  planUsd: number | null;
  balanceUsd: number | null;
  /** What a minute of included time is worth, to show it in dollars. */
  usdPerMinute: number;
}

export function boatMinutesView(reading: BoatReading, now = Date.now()): BoatMinutesView {
  const base: BoatMinutesView = {
    status: "not_available",
    reason: null,
    accountLogin: "",
    quotaMinutes: FREE_MINUTES.boat,
    usedMinutes: 0,
    burnRatePerHour: null,
    cycleStart: cycleStart(new Date(now)).toISOString(),
    resetsAt: null,
    syncedAt: null,
    held: null,
    plan: null,
    planUsd: null,
    balanceUsd: null,
    usdPerMinute: BOAT_INCLUDED_MINUTE_USD,
  };
  if (!reading.ok) return { ...base, reason: reading.reason };
  const { account } = reading;
  const view: BoatMinutesView = {
    ...base,
    accountLogin: reading.accountLogin,
    syncedAt: new Date(reading.readAt).toISOString(),
    held: boatHeld(reading)?.reason ?? null,
    plan: account.plan.key,
    planUsd: account.plan.dollars,
    balanceUsd: account.walletUsd,
    usdPerMinute: (account.vmHourUsd ?? BOAT_INCLUDED_MINUTE_USD * 60) / 60,
  };
  const minutes = boatMinutes(reading);
  if (!minutes || !account.included) return { ...view, reason: "no_free_minutes" };
  const resetsAt = account.included.periodEnd;
  return {
    ...view,
    status: "ok",
    quotaMinutes: account.included.hours * 60,
    usedMinutes: minutes.usedMinutes,
    resetsAt,
    cycleStart: resetsAt ? monthBefore(resetsAt) : view.cycleStart,
  };
}

/** The period's start, a calendar month before its end. */
function monthBefore(iso: string) {
  const end = new Date(iso);
  if (Number.isNaN(end.getTime())) return iso;
  const start = new Date(end);
  start.setUTCMonth(end.getUTCMonth() - 1);
  return start.toISOString();
}
