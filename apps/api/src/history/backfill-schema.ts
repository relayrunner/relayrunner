import { bigint, boolean, jsonb, pgTable, text } from "drizzle-orm/pg-core";

/**
 * How far copying old rows has got (backfill.ts), a row per step. Only Postgres has it, so it isn't
 * in schema.ts with the copies of D1's tables. Emptying it starts the backfill over.
 */
export const historyBackfill = pgTable("history_backfill", {
  step: text("step").primaryKey(),
  /** The last key queued, or for the comparison where the next range starts (Unix milliseconds). */
  position: jsonb("position").$type<number[]>().notNull(),
  /** Rows queued so far, or for the comparison the ranges that never matched. */
  total: bigint("total", { mode: "number" }).notNull(),
  done: boolean("done").notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});
