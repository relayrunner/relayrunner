// Reads the limits on a workspace's provider accounts with its connections, for the Router.
import type { HostedProviderId } from "@relayrunner/providers";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { workspaceLogin } from "../../github/installations.ts";
import { log } from "../../log.ts";
import { type AccountRoom, HOLD_MS } from "../../routing/running-limits.ts";
import { ProviderAuthError, ProviderBusyError } from "../connections/billing/types.ts";
import { connectionBearer, type OAuthEnv } from "../connections/boat-oauth.ts";
import { PROVIDER_LIMITS } from "./index.ts";
import type {
  AccountLimits,
  AccountReading,
  KnownLimits,
  LimitedJob,
  LimitsContext,
  ProviderLimits,
  Unreadable,
} from "./types.ts";

// How long a failed read is reused, so jobs don't each wait on a provider that isn't answering.
const FAILED_REUSE_MS = 10_000;
// The longest a provider that asked us to slow down is left alone.
const MAX_WAIT_MS = 10 * 60_000;
// How long the last reading stands in for one that fails. Credit and holds move with every job.
const LAST_READING_MS = 10 * 60_000;
// How long a part that rarely changes is reused.
const LASTING_MS = 10 * 60_000;
// How long a stored limit is used after it was last read. The plan can change in the meantime.
const SAVED_MS = 24 * 60 * 60_000;
// How often an unchanged limit is stored again, to say it was still read then.
const SAVE_AGAIN_MS = 60 * 60_000;
const SAVED_KEY = "provider-limits:";

type CountedRoom = Pick<Exclude<AccountRoom, { unit: "usd" }>, "unit" | "limit">;

/** `at` is when it was last read. */
type SavedRoom = CountedRoom & { at: number };

interface GoodReading {
  ok: true;
  account: unknown;
  at: number;
  /** When the key was saved, which tells one account's readings from the next one's. */
  keySavedAt: number;
  /** Whether every part was read. */
  whole: boolean;
}

type Reading =
  | GoodReading
  | { ok: false; why: Unreadable; lastPlan: string | null; keySavedAt: number | null };

/** The job and vCPU limits an account last had, stored so they outlive the Router's memory. */
interface SavedLimits {
  keySavedAt: number;
  rooms: SavedRoom[];
}

/** What's kept of one provider between readings. */
interface Kept {
  /** The reading jobs share, and until when. */
  shared?: { until: number; reading: Promise<Reading> };
  last?: GoodReading;
  saved?: SavedLimits;
  lasting: Map<string, { at: number; keySavedAt: number; value: unknown }>;
}

/** One workspace's provider accounts. */
export class ProviderAccounts {
  private kept = new Map<HostedProviderId, Kept>();

  constructor(
    private env: OAuthEnv,
    private storage: Pick<DurableObjectStorage, "get" | "put">,
  ) {}

  /** The limits on a job at a provider, or null for one with no ProviderLimits. */
  async limitsFor(
    db: Db,
    workspaceId: string,
    provider: HostedProviderId,
    job: LimitedJob,
  ): Promise<KnownLimits | null> {
    const limits = PROVIDER_LIMITS[provider];
    if (!limits) return null;
    const kept = this.keptOf(provider);
    const reading = await this.read(kept, db, workspaceId, provider, limits);
    const without = (why: Unreadable, lastPlan: string | null) =>
      limits.withoutAccount?.(why, lastPlan) ?? {};
    if (!reading.ok && reading.why !== "read_failed") return without(reading.why, reading.lastPlan);
    if (reading.ok) {
      const age = Date.now() - reading.at;
      const found = limits.limitsFor(reading.account, job);
      if (age < limits.reuseMs) {
        await this.save(kept, provider, reading, found);
        return found;
      }
      if (age < LAST_READING_MS) return { ...withoutOldUse(found, age), old: true };
    }
    const rooms = await this.savedRooms(kept, provider, reading.keySavedAt);
    if (rooms.length > 0) return { rooms: countedRooms(rooms), old: true };
    return without(
      "read_failed",
      reading.ok ? (limits.planOf?.(reading.account) ?? null) : reading.lastPlan,
    );
  }

  /** A provider's account as last read, for one with ProviderLimits. */
  async reading(
    db: Db,
    workspaceId: string,
    provider: HostedProviderId,
  ): Promise<AccountReading<unknown>> {
    const limits = PROVIDER_LIMITS[provider];
    if (!limits) return { ok: false, reason: "not_connected" };
    const kept = this.keptOf(provider);
    let reading = await this.read(kept, db, workspaceId, provider, limits);
    // Someone who just connected or removed a key sees it right away.
    const connections = schema.providerConnection;
    const [connection] = await db
      .select({ createdAt: connections.createdAt })
      .from(connections)
      .where(and(eq(connections.workspaceId, workspaceId), eq(connections.provider, provider)))
      .limit(1);
    if (reading.keySavedAt !== (connection?.createdAt.getTime() ?? null)) {
      kept.shared = undefined;
      reading = await this.read(kept, db, workspaceId, provider, limits);
    }
    return reading.ok
      ? { ok: true, account: reading.account, readAt: reading.at }
      : { ok: false, reason: reading.why };
  }

  private keptOf(provider: HostedProviderId): Kept {
    let kept = this.kept.get(provider);
    if (!kept) this.kept.set(provider, (kept = { lasting: new Map() }));
    return kept;
  }

  private read(
    kept: Kept,
    db: Db,
    workspaceId: string,
    provider: HostedProviderId,
    limits: ProviderLimits<unknown>,
  ): Promise<Reading> {
    if (kept.shared && Date.now() < kept.shared.until) return kept.shared.reading;
    const wait = { ms: 0 };
    const shared = {
      until: Date.now() + limits.reuseMs,
      reading: readAccount(this.env, db, workspaceId, provider, limits, kept.lasting, wait).then(
        (reading) => {
          const failed = !reading.ok && reading.why === "read_failed";
          if (wait.ms > 0) shared.until = Date.now() + wait.ms;
          else if (!reading.ok) shared.until = Math.min(shared.until, Date.now() + FAILED_REUSE_MS);
          const { last } = kept;
          if (
            (failed || wait.ms > 0) &&
            last &&
            [last.keySavedAt, null].includes(reading.keySavedAt)
          )
            return last;
          kept.last = reading.ok ? reading : undefined;
          return reading;
        },
      ),
    };
    kept.shared = shared;
    return shared.reading;
  }

  /** Stores the account's job and vCPU limits when they changed, or were last stored a while ago. */
  private async save(
    kept: Kept,
    provider: HostedProviderId,
    { keySavedAt, whole, at }: GoodReading,
    { rooms }: AccountLimits,
  ) {
    // A provider that holds every job doesn't say what room there'd be.
    if (!rooms) return;
    const now: SavedRoom[] = countedRooms(rooms).map((room) => ({ ...room, at }));
    // A part that couldn't be read may be the one with a limit.
    if (!whole)
      for (const room of await this.savedRooms(kept, provider, keySavedAt))
        if (!now.some(({ unit }) => unit === room.unit)) now.push(room);
    const saved: SavedLimits = { keySavedAt, rooms: now };
    if (kept.saved && sameLimits(saved, kept.saved)) return;
    if (now.length === 0 && !kept.saved) return;
    kept.saved = saved;
    try {
      await this.storage.put(SAVED_KEY + provider, saved);
    } catch (error) {
      log.warn("provider.limits_unsaved", "provider limits not stored", { provider, error });
    }
  }

  /**
   * The limits last stored for the key saved at `keySavedAt`, or for any key when that's unknown,
   * without those read too long ago.
   */
  private async savedRooms(
    kept: Kept,
    provider: HostedProviderId,
    keySavedAt: number | null,
  ): Promise<SavedRoom[]> {
    try {
      kept.saved ??= await this.storage.get<SavedLimits>(SAVED_KEY + provider);
    } catch (error) {
      log.warn("provider.limits_unsaved", "provider limits not read", { provider, error });
    }
    const { saved } = kept;
    if (!saved || ![saved.keySavedAt, null].includes(keySavedAt)) return [];
    return saved.rooms.filter(({ at }) => Date.now() - at < SAVED_MS);
  }
}

const countedRooms = (rooms: AccountRoom[]): CountedRoom[] =>
  rooms.flatMap((room) =>
    room.unit === "usd" || room.someRepos ? [] : [{ unit: room.unit, limit: room.limit }],
  );

const sameLimits = (now: SavedLimits, before: SavedLimits) =>
  now.keySavedAt === before.keySavedAt &&
  now.rooms.length === before.rooms.length &&
  now.rooms.every(({ unit, limit, at }, i) => {
    const old = before.rooms[i];
    return unit === old.unit && limit === old.limit && at - old.at < SAVE_AGAIN_MS;
  });

/**
 * An old reading's limits. Past HOLD_MS the Router no longer adds the jobs it sent since to what the
 * provider said was in use, so it counts the account's jobs itself.
 */
function withoutOldUse(limits: AccountLimits, age: number): AccountLimits {
  if (age < HOLD_MS) return limits;
  const { busy: _, rooms, ...rest } = limits;
  if (!rooms) return rest;
  return {
    ...rest,
    rooms: [...rooms.filter((room) => room.unit === "usd"), ...countedRooms(rooms)],
  };
}

/** Never throws: a provider or database that doesn't answer shouldn't stop a job. */
async function readAccount(
  env: OAuthEnv,
  db: Db,
  workspaceId: string,
  provider: HostedProviderId,
  limits: ProviderLimits<unknown>,
  lasting: Kept["lasting"],
  /** Set to how long the provider asked to be left alone. */
  wait: { ms: number },
): Promise<Reading> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, provider));
  let whole = true;
  const unreadable = (error: unknown) => {
    whole = false;
    if (error instanceof ProviderBusyError) {
      const { retryAfterSeconds } = error;
      wait.ms = Math.max(wait.ms, Math.min(retryAfterSeconds * 1000, MAX_WAIT_MS));
      log.warn("provider.account_busy", "provider asked us to slow down", {
        workspaceId,
        provider,
        retryAfterSeconds,
        error,
      });
    } else
      log.warn("provider.account_unreadable", "provider account unreadable", {
        workspaceId,
        provider,
        error,
      });
    return null;
  };
  let lastPlan: string | null = null;
  let keySavedAt: number | null = null;
  try {
    const [connection] = await db
      .select({
        token: connections.token,
        options: connections.options,
        failure: connections.failure,
        plan: connections.plan,
        createdAt: connections.createdAt,
      })
      .from(connections)
      .where(key)
      .limit(1);
    if (!connection) return { ok: false, why: "not_connected", lastPlan, keySavedAt };
    lastPlan = connection.plan;
    const savedAt = connection.createdAt.getTime();
    keySavedAt = savedAt;
    // A refused key stays refused until someone pastes a new one, which clears the failure.
    if (connection.failure === "token_rejected")
      return { ok: false, why: "token_rejected", lastPlan, keySavedAt };
    const token = await connectionBearer(env, db, workspaceId, provider, connection.token);
    const ctx: LimitsContext = {
      token,
      options: connection.options,
      fetch,
      githubAccount: () => workspaceLogin(db, workspaceId),
      optional: (part) => part.catch(unreadable),
      lasting: async <T>(name: string, read: () => Promise<T>) => {
        const stored = lasting.get(name);
        const known = stored?.keySavedAt === savedAt ? stored : undefined;
        if (known && Date.now() - known.at < LASTING_MS) return known.value as T;
        try {
          const value = await read();
          lasting.set(name, { at: Date.now(), keySavedAt: savedAt, value });
          return value;
        } catch (error) {
          if (!known || error instanceof ProviderAuthError) throw error;
          unreadable(error);
          return known.value as T;
        }
      },
    };
    const account = await limits.readAccount(ctx);
    const plan = limits.planOf?.(account);
    if (plan && plan !== lastPlan)
      await db.update(connections).set({ plan }).where(key).catch(unreadable);
    return { ok: true, account, at: Date.now(), keySavedAt: savedAt, whole };
  } catch (error) {
    unreadable(error);
    if (!(error instanceof ProviderAuthError))
      return { ok: false, why: "read_failed", lastPlan, keySavedAt };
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
    return { ok: false, why: "token_rejected", lastPlan, keySavedAt };
  }
}
