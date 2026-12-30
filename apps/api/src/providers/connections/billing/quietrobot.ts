// Quiet Robot's REST API with a read-only API key (https://api.quietrobot.ai/api/v1/openapi.json).
// It has each job's cost too, but a sync stores no rows yet.
import {
  type AdapterContext,
  type BillingAdapter,
  num,
  ProviderApiError,
  requestJson,
  text,
} from "./types.ts";

const BASE = "https://api.quietrobot.ai/api/v1";

/**
 * What a connection's `plan` holds while the account has no card or credit: the Free plan's limits,
 * which Pay as you go has too until a card is added. They're one job at a time, and API keys that
 * last 7 days at most (https://www.quietrobot.ai/docs/sandboxes/plans-and-limits).
 */
const NO_CARD_PLAN = "free";
const NO_CARD_JOBS = 1;
const NO_CARD_KEY_MS = 7 * 86_400_000;

/**
 * The latest a key saved at `savedAt` can work, or null on a plan whose keys can last. Quiet Robot
 * doesn't say when a key ends, and it may have been made some time before it was saved.
 */
export const quietRobotKeyEnds = (plan: string | null, savedAt: Date) =>
  plan === NO_CARD_PLAN ? new Date(savedAt.getTime() + NO_CARD_KEY_MS) : null;

export interface QuietRobotAccount {
  /** The Quiet Robot organization the key belongs to. */
  name: string | null;
  plan: string | null;
  /** The most jobs that can run at once, when the plan has a hard limit. */
  limit: number | null;
  /** Whether there's a card or credit to start a job with, or null when Quiet Robot doesn't say. */
  creditReady: boolean | null;
}

export async function quietRobotAccount(ctx: AdapterContext): Promise<QuietRobotAccount> {
  const [usage, setup] = await Promise.all([
    requestJson<{
      organization?: { name?: unknown } | null;
      plan?: { id?: unknown };
      limits?: { concurrent?: unknown } | null;
    }>(ctx, `${BASE}/usage`),
    requestJson<{ credit?: { ready?: unknown; status?: unknown } }>(
      ctx,
      `${BASE}/github-runners/setup`,
    ),
  ]);
  const plan = text(usage.plan?.id);
  if (!plan) throw new ProviderApiError("Quiet Robot's answer had no plan");
  const ready = setup.credit?.ready;
  // Only Free lists its limits, but Pay as you go without a card or credit has the same one, so
  // it's one job unless Quiet Robot says there is a card or credit.
  const status = text(setup.credit?.status);
  const limit =
    num(usage.limits?.concurrent) ?? (status === null || status === "none" ? NO_CARD_JOBS : null);
  return {
    name: text(usage.organization?.name),
    plan: limit === null ? plan : NO_CARD_PLAN,
    limit,
    creditReady: typeof ready === "boolean" ? ready : null,
  };
}

export const quietrobot: BillingAdapter = {
  async verify(ctx) {
    const { name, plan } = await quietRobotAccount(ctx);
    return { accountName: name, plan };
  },

  async usage() {
    return { jobs: [], days: [] };
  },
};
