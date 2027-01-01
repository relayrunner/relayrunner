import { and, eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import { HOLD_MS } from "../routing/running-limits.ts";
import { eligiblePool } from "../runner-pools/pick.ts";
import type { PoolReservation, PoolRoute, PoolRun } from "../runner-pools/reservations.ts";
import { isPoolStatusFresh, type PoolStatus } from "../runner-pools/status.ts";
import { presentLinkedPool, sameReport } from "../runner-pools/store.ts";
import { AppObject } from "./app-object.ts";

type Reading = { generation: string; report: PoolStatus };
type Hold = PoolReservation & { expiresAt: number };
const holdKey = (routeId: string) => `hold:${routeId}`;

function sameRun(hold: Hold, run: PoolRun) {
  return (
    hold.installationId === run.installationId &&
    hold.repositoryId === run.repositoryId &&
    hold.runId === run.runId &&
    hold.runAttempt === run.runAttempt
  );
}

// One object per pool. Registration and permissions stay in the app database.
// Serialize across those reads so a delayed request can't replace a newer report
// or grant a slot another pick took while it was waiting for the database.
export class RunnerPoolLink extends AppObject {
  async report(poolId: string, generation: string, report: PoolStatus) {
    return this.ctx.blockConcurrencyWhile(
      async (): Promise<"ok" | "revoked" | "invalid" | "conflict"> => {
        if (!this.#owns(poolId)) return "revoked";
        const pool = schema.runnerPool;
        const [registered] = await createDb(this.env.DB)
          .select({ id: pool.id })
          .from(pool)
          .where(and(eq(pool.id, poolId), eq(pool.linkGeneration, generation)));
        if (!registered) return "revoked";
        const previous = await this.#reading(generation);
        if (!isPoolStatusFresh(report.observedAt, report.sampledAt, Date.now())) return "invalid";
        if (previous && previous.observedAt >= report.observedAt) {
          return sameReport(previous, report) ? "ok" : "conflict";
        }
        await this.ctx.storage.put("reading", { generation, report });
        return "ok";
      },
    );
  }

  async status(generation: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const report = await this.#reading(generation);
      const holds = await this.#holds();
      return { report, held: holds.size };
    });
  }

  async reserve(generation: string, input: PoolReservation) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!this.#owns(input.poolId)) return false;
      const report = await this.#reading(generation);
      if (!report) return false;
      // Check access again after the Router's GitHub request, inside the same
      // critical section as the capacity decision.
      const target = await eligiblePool(createDb(this.env.DB), input);
      if (
        !target ||
        target.pool.linkGeneration !== generation ||
        target.pool.runnerGroupId !== input.runnerGroupId
      )
        return false;
      const holds = await this.#holds();
      const now = Date.now();
      const pool = presentLinkedPool(target.pool, now, { report, held: holds.size });
      if (pool.status !== "ready") return false;
      const key = holdKey(input.routeId);
      const existing = holds.get(key);
      if (existing) return sameRun(existing, input) && existing.workspaceId === input.workspaceId;
      if (!pool.available) return false;
      const expiresAt = now + HOLD_MS;
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(expiresAt);
      await this.ctx.storage.put(key, { ...input, expiresAt });
      return true;
    });
  }

  async release(input: PoolRoute) {
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!this.#owns(input.poolId)) return;
      const key = holdKey(input.routeId);
      const hold = await this.ctx.storage.get<Hold>(key);
      if (hold?.workspaceId === input.workspaceId) await this.ctx.storage.delete(key);
    });
  }

  async releaseRun(run: PoolRun) {
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.#holds(run);
    });
  }

  async purge() {
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }

  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const holds = await this.#holds();
      let next = Infinity;
      for (const hold of holds.values()) next = Math.min(next, hold.expiresAt);
      if (next < Infinity) await this.ctx.storage.setAlarm(next);
    });
  }

  #owns(poolId: string) {
    return this.ctx.id.equals(this.env.RUNNER_POOL_LINK.idFromName(poolId));
  }

  // Rotation invalidates the reading immediately. Holds survive token changes.
  async #reading(generation: string) {
    const reading = await this.ctx.storage.get<Reading>("reading");
    return reading?.generation === generation ? reading.report : null;
  }

  // Alarms can arrive late. Always exclude expired holds before counting slots.
  async #holds(completed?: PoolRun) {
    const holds = await this.ctx.storage.list<Hold>({ prefix: "hold:" });
    const now = Date.now();
    const removed: string[] = [];
    for (const [key, hold] of holds) {
      if (hold.expiresAt <= now || (completed && sameRun(hold, completed))) {
        holds.delete(key);
        removed.push(key);
      }
    }
    // Durable Object storage accepts at most 128 keys per delete.
    for (let i = 0; i < removed.length; i += 128)
      await this.ctx.storage.delete(removed.slice(i, i + 128));
    return holds;
  }
}
