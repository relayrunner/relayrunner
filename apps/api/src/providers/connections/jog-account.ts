// Jog's balance, for the Router's Jog step. Out of credit, Jog fails a job before its first step
// (JOG-102) and never hands it back, and its free minutes only count while the account has credit
// (https://usejog.com/docs/runners.md). So with nothing left to spend, the step passes the job on
// instead; and a step with a minutes limit (`limit.percent`) counts Jog's own free minutes rather
// than RelayRunner's estimate (src/providers/minutes/spend-minutes.ts).
//
// Everything comes from Jog's `GET /billing/balance`, read with the workspace's Jog connection
// right before the step takes a job, and reused for a minute. Without a connection, with a token
// Jog refuses, or when the read fails, the step goes on as it did before the connection: a missing
// number shouldn't stall CI.
import type { ProviderHeld } from "@relayrunner/activity";
import { nextReset, periodStart } from "@relayrunner/runner-order";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import type { SpendMinutes } from "../minutes/spend-minutes.ts";
import { ProviderAuthError } from "./billing/index.ts";
import { type JogBalance, jogBalance } from "./billing/jog.ts";
import { openToken, type TokenKeys } from "./provider-tokens.ts";

/** Why a workspace's Jog balance can't be read. */
export type JogReadFailure = "not_connected" | "token_rejected" | "read_failed";

export type JogReading =
  | { ok: true; balance: JogBalance; account: string; readAt: number }
  | { ok: false; reason: JogReadFailure };

/** Read the workspace's Jog balance with its connection. Never throws. */
export async function readJogBalance(
  env: TokenKeys,
  db: Db,
  workspaceId: string,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<JogReading> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "jog"));
  const [connection] = await db
    .select({
      token: connections.token,
      options: connections.options,
      failure: connections.failure,
    })
    .from(connections)
    .where(key)
    .limit(1);
  if (!connection) return { ok: false, reason: "not_connected" };
  // A refused token stays refused until someone pastes a new one, which clears the failure.
  if (connection.failure === "token_rejected") return { ok: false, reason: "token_rejected" };
  try {
    const token = await openToken(env, workspaceId, "jog", connection.token);
    const balance = await jogBalance({ token, options: connection.options, fetch: fetcher });
    return {
      ok: true,
      balance,
      account: connection.options.organization ?? "",
      readAt: now.getTime(),
    };
  } catch (error) {
    log.warn("provider.jog_unreadable", "jog balance unreadable", { workspaceId, error });
    if (error instanceof ProviderAuthError) {
      // The provider page's Connection tab then says the token stopped working.
      await db
        .update(connections)
        .set({ failure: "token_rejected", error: errorMessage(error).slice(0, 500), failedAt: now })
        .where(key);
      return { ok: false, reason: "token_rejected" };
    }
    return { ok: false, reason: "read_failed" };
  }
}

/** Jog's free minutes as a minutes limit reads them, or null when Jog didn't say. */
export function jogMinutes(reading: JogReading | null): MinutesUsage | null {
  if (!reading?.ok || !reading.balance.freeMinutes) return null;
  const { month, used } = reading.balance.freeMinutes;
  return {
    status: "ok",
    accountLogin: reading.account,
    quotaMinutes: month,
    usedMinutes: used,
    // A live reading: no billing lag to leave runway for.
    burnRatePerHour: null,
  };
}

/** Whether Jog would fail a job now for want of credit, or null when it would run it (or can't tell). */
export function jogHeld(reading: JogReading | null): ProviderHeld | null {
  if (!reading?.ok) return null;
  const { availableUsd, creditLineUsd } = reading.balance;
  if (availableUsd !== null && availableUsd + creditLineUsd <= 0)
    return { reason: "out_of_credit" };
  return null;
}

/**
 * The dashboard's free minutes for Jog: the connection's live count when it has one, else
 * RelayRunner's own estimate.
 */
export function jogMinutesView(
  reading: JogReading,
  estimate: SpendMinutes,
  now = Date.now(),
): SpendMinutes {
  const live = jogMinutes(reading);
  if (!reading.ok || !live) return estimate;
  return {
    ...estimate,
    accountLogin: live.accountLogin || estimate.accountLogin,
    quotaMinutes: live.quotaMinutes,
    usedMinutes: live.usedMinutes,
    // Jog counts the UTC calendar month, whatever day is set for its spend limit.
    cycleStart: periodStart(now).toISOString(),
    resetsAt: nextReset(now).toISOString(),
    resetReported: true,
  };
}
