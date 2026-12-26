// Avrea's free tier, for the Router's Avrea step. Avrea's free tier is $12 of credit a month, which a
// step with a minutes limit (`limit.percent`) counts as 3,000 2-vCPU minutes: it stops at a share of
// the credit Avrea itself says is left this billing period (free_tier_cents_total and
// free_tier_cents_remaining on GET /orgs/{id}/billing/current-usage,
// src/providers/connections/billing/avrea.ts).
//
// The count is read with the workspace's Avrea connection right before the step takes a job, and
// reused for a minute. Avrea's own number is the only one used: the credit also pays for Git
// Mirroring and other usage RelayRunner never sees, so it doesn't estimate one from jobs. Without a
// connection, with a token Avrea refuses, or when the read fails, the step goes on taking jobs: a
// missing number shouldn't stall CI.
import { FREE_MINUTES, monthAfter, nextReset, periodStart } from "@relayrunner/runner-order";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import { type AvreaFreeMinutes, avreaFreeMinutes } from "./billing/avrea.ts";
import { ProviderAuthError } from "./billing/index.ts";
import { openToken, type TokenKeys } from "./provider-tokens.ts";

/** Why a workspace's Avrea minutes can't be read. */
export type AvreaReadFailure = "not_connected" | "token_rejected" | "read_failed";

export type AvreaReading =
  | { ok: true; freeMinutes: AvreaFreeMinutes | null; readAt: number }
  | { ok: false; reason: AvreaReadFailure };

/** Read the workspace's Avrea free minutes with its connection. Never throws. */
export async function readAvreaMinutes(
  env: TokenKeys,
  db: Db,
  workspaceId: string,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<AvreaReading> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "avrea"));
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
    const token = await openToken(env, workspaceId, "avrea", connection.token);
    const freeMinutes = await avreaFreeMinutes({
      token,
      options: connection.options,
      fetch: fetcher,
    });
    return { ok: true, freeMinutes, readAt: now.getTime() };
  } catch (error) {
    log.warn("provider.avrea_unreadable", "avrea free minutes unreadable", { workspaceId, error });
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

/** Avrea's free minutes as a minutes limit reads them, or null when Avrea didn't say. */
export function avreaMinutes(reading: AvreaReading | null): MinutesUsage | null {
  if (!reading?.ok || !reading.freeMinutes) return null;
  return {
    status: "ok",
    // A service token names no account, and the connection is the workspace's own.
    accountLogin: "",
    quotaMinutes: reading.freeMinutes.total,
    usedMinutes: reading.freeMinutes.used,
    // A live reading: no billing lag to leave runway for.
    burnRatePerHour: null,
  };
}

/** The dashboard's free minutes for Avrea (GET /api/providers/avrea/minutes). */
export interface AvreaMinutesView extends MinutesUsage {
  reason: AvreaReadFailure | "no_free_minutes" | null;
  cycleStart: string;
  // When Avrea's billing period ends and the credit starts over (ISO).
  resetsAt: string;
  // The date is the provider's own, so no reset day set here moves it.
  resetReported?: true;
  syncedAt: string | null;
}

/** The Router's Avrea count, or why there isn't one. */
export function avreaMinutesView(reading: AvreaReading, now = Date.now()): AvreaMinutesView {
  const base = {
    accountLogin: "",
    quotaMinutes: FREE_MINUTES.avrea,
    usedMinutes: 0,
    burnRatePerHour: null,
    cycleStart: periodStart(now).toISOString(),
    resetsAt: nextReset(now).toISOString(),
    syncedAt: null,
  };
  if (!reading.ok) return { ...base, status: "not_available", reason: reading.reason };
  const view = { ...base, syncedAt: new Date(reading.readAt).toISOString() };
  const free = reading.freeMinutes;
  if (!free) return { ...view, status: "not_available", reason: "no_free_minutes" };
  return {
    ...view,
    status: "ok",
    reason: null,
    quotaMinutes: free.total,
    usedMinutes: free.used,
    cycleStart: free.periodStart ?? view.cycleStart,
    resetsAt: monthAfter(free.periodStart) ?? view.resetsAt,
    resetReported: true,
  };
}
