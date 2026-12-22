/**
 * The plans a workspace can be on and what each one allows. A workspace with no plan is on free.
 * This file holds limits only. Prices live in Stripe.
 */

export const PLAN_IDS = ["free", "paid"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/** A null limit means no limit. */
export interface PlanLimits {
  /** Relays routed per minute and per UTC day. Past either, only GitHub-hosted steps take jobs. */
  relaysPerMinute: number | null;
  relaysPerDay: number | null;
  /** Jobs stored in full per UTC month. Past it, only finished jobs and runs are stored. */
  jobsPerMonth: number | null;
}

export interface Plan {
  name: string;
  limits: PlanLimits;
}

export const PLANS: Record<PlanId, Plan> = {
  free: {
    name: "Free",
    limits: { relaysPerMinute: 600, relaysPerDay: 10_000, jobsPerMonth: null },
  },
  paid: {
    name: "Paid",
    limits: { relaysPerMinute: 600, relaysPerDay: 25_000, jobsPerMonth: null },
  },
};

export const isPlanId = (value: unknown): value is PlanId =>
  (PLAN_IDS as readonly unknown[]).includes(value);
