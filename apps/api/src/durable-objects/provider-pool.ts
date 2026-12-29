import { log } from "../log.ts";
import { ProviderBackoff } from "../routing/api-provider-pick.ts";
import { poolLimit } from "../routing/balance-pool.ts";
import type { ProviderRefusal } from "../routing/routing.ts";
import { AppObject } from "./app-object.ts";

// A slot nobody gave back is dropped after this long. Every machine ends within an hour
// (SANDBOX_TIMEOUT_MS), so by then this one has too.
export const SLOT_FOR_MS = 2 * 60 * 60_000;

const SLOT_KEY = "slot:";
const BACKOFF_KEY = "backoff";

interface Slot {
  provider: string;
  workspaceId: string;
  at: number;
}

// One object for the whole balance pool (src/routing/balance-pool.ts), since every workspace's jobs
// share RelayRunner's own account with each provider. It counts the machines running on each one,
// so a job isn't sent where there's no room, and remembers which said they were full or keep
// failing. The ProviderRunner takes a slot before it asks for a machine and gives it back once the
// provider has none for it.
export class ProviderPool extends AppObject {
  /** Counts a machine on a provider, or says why it can't take one. Not `limited`: always counts. */
  async take(slot: {
    provider: string;
    requestId: string;
    workspaceId: string;
    limited: boolean;
  }): Promise<ProviderRefusal | null> {
    const { provider, requestId, workspaceId, limited } = slot;
    const now = Date.now();
    // Nothing else runs between the count and the write, so two jobs can't take the last slot.
    return this.ctx.blockConcurrencyWhile(async () => {
      const refused = limited ? (await this.refusals([provider], now))[0]! : null;
      if (refused) return refused;
      await this.ctx.storage.put(SLOT_KEY + requestId, {
        provider,
        workspaceId,
        at: now,
      } satisfies Slot);
      return null;
    });
  }

  /** The provider has no machine for the request any more. */
  async free(requestId: string): Promise<void> {
    await this.ctx.storage.delete(SLOT_KEY + requestId);
  }

  /** What a provider answered a start, or null once one of its runners came online. */
  async answered(
    provider: string,
    refused: ProviderRefusal | null,
    retryAfterSeconds?: number | null,
  ): Promise<void> {
    const backoff = await this.backoff();
    backoff.record(provider, refused, Date.now(), retryAfterSeconds);
    await this.ctx.storage.put(BACKOFF_KEY, backoff.entries());
  }

  /** Why none of these providers can take a job now, or null when one can. */
  async closed(providers: string[]): Promise<ProviderRefusal | null> {
    const refusals = await this.refusals(providers, Date.now());
    if (refusals.some((refused) => refused === null)) return null;
    // Full says more than failing: room comes back by itself.
    return refusals.find((refused) => refused?.outcome === "full") ?? refusals[0] ?? null;
  }

  private async refusals(providers: string[], now: number): Promise<(ProviderRefusal | null)[]> {
    const [slots, backoff] = await Promise.all([this.slots(now), this.backoff()]);
    return providers.map((provider) => {
      if (backoff.blocked(provider, now)) return backoff.skipReason(provider);
      const running = slots.filter((slot) => slot.provider === provider).length;
      const limit = poolLimit(provider);
      return limit !== null && running >= limit ? { outcome: "full", code: "pool_full" } : null;
    });
  }

  private async backoff() {
    return new ProviderBackoff(
      await this.ctx.storage.get<ReturnType<ProviderBackoff["entries"]>>(BACKOFF_KEY),
    );
  }

  private async slots(now: number): Promise<Slot[]> {
    const stored = await this.ctx.storage.list<Slot>({ prefix: SLOT_KEY });
    const stale = [...stored].filter(([, slot]) => now - slot.at >= SLOT_FOR_MS);
    if (stale.length > 0) {
      // delete() takes at most 128 keys at a time; the next call drops the rest.
      await this.ctx.storage.delete(stale.slice(0, 128).map(([key]) => key));
      log.warn("provider_pool.stale_slots", "dropped slots nobody gave back", {
        count: stale.length,
        providers: [...new Set(stale.map(([, slot]) => slot.provider))],
      });
    }
    return [...stored.values()].filter((slot) => now - slot.at < SLOT_FOR_MS);
  }
}
