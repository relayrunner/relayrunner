// Reads the limits on a workspace's provider accounts with its connections, for the Router.
import type { HostedProviderId } from "@relayrunner/providers";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";
import { ProviderAuthError } from "../connections/billing/types.ts";
import { connectionBearer, type OAuthEnv } from "../connections/boat-oauth.ts";
import { PROVIDER_LIMITS } from "./index.ts";
import type { AccountLimits, LimitedJob, ProviderLimits, Unreadable } from "./types.ts";

// How long a failed read is reused, so jobs don't each wait on a provider that isn't answering.
const FAILED_REUSE_MS = 10_000;

type Reading =
  | { ok: true; account: unknown }
  | { ok: false; why: Unreadable; lastPlan: string | null };

/** One workspace's provider accounts. */
export class ProviderAccounts {
  private readings = new Map<HostedProviderId, { until: number; reading: Promise<Reading> }>();

  constructor(private env: OAuthEnv) {}

  /** The limits on a job at a provider, or null for one with no ProviderLimits. */
  async limitsFor(
    db: Db,
    workspaceId: string,
    provider: HostedProviderId,
    job: LimitedJob,
  ): Promise<AccountLimits | null> {
    const limits = PROVIDER_LIMITS[provider];
    if (!limits) return null;
    const reading = await this.read(db, workspaceId, provider, limits);
    if (reading.ok) return limits.limitsFor(reading.account, job);
    return limits.withoutAccount?.(reading.why, reading.lastPlan) ?? {};
  }

  private read(
    db: Db,
    workspaceId: string,
    provider: HostedProviderId,
    limits: ProviderLimits<unknown>,
  ): Promise<Reading> {
    const cached = this.readings.get(provider);
    if (cached && Date.now() < cached.until) return cached.reading;
    const entry = {
      until: Date.now() + limits.reuseMs,
      reading: readAccount(this.env, db, workspaceId, provider, limits),
    };
    this.readings.set(provider, entry);
    void entry.reading.then((reading) => {
      if (!reading.ok) entry.until = Math.min(entry.until, Date.now() + FAILED_REUSE_MS);
    });
    return entry.reading;
  }
}

/** Never throws: a provider or database that doesn't answer shouldn't stop a job. */
async function readAccount(
  env: OAuthEnv,
  db: Db,
  workspaceId: string,
  provider: HostedProviderId,
  limits: ProviderLimits<unknown>,
): Promise<Reading> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, provider));
  const unreadable = (error: unknown) => {
    log.warn("provider.account_unreadable", "provider account unreadable", {
      workspaceId,
      provider,
      error,
    });
    return null;
  };
  let lastPlan: string | null = null;
  try {
    const [connection] = await db
      .select({
        token: connections.token,
        options: connections.options,
        failure: connections.failure,
        plan: connections.plan,
      })
      .from(connections)
      .where(key)
      .limit(1);
    if (!connection) return { ok: false, why: "not_connected", lastPlan };
    lastPlan = connection.plan;
    // A refused key stays refused until someone pastes a new one, which clears the failure.
    if (connection.failure === "token_rejected")
      return { ok: false, why: "token_rejected", lastPlan };
    const token = await connectionBearer(env, db, workspaceId, provider, connection.token);
    const account = await limits.readAccount({
      token,
      options: connection.options,
      fetch,
      optional: (part) => part.catch(unreadable),
    });
    const plan = limits.planOf?.(account);
    if (plan && plan !== lastPlan)
      await db.update(connections).set({ plan }).where(key).catch(unreadable);
    return { ok: true, account };
  } catch (error) {
    unreadable(error);
    if (!(error instanceof ProviderAuthError)) return { ok: false, why: "read_failed", lastPlan };
    // The provider page's Connection tab then says the key stopped working.
    await db
      .update(connections)
      .set({
        failure: "token_rejected",
        error: errorMessage(error).slice(0, 500),
        failedAt: new Date(),
      })
      .where(key)
      .catch(unreadable);
    return { ok: false, why: "token_rejected", lastPlan };
  }
}
