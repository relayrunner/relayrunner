// The GitHub account's minutes for the dev preview (lib/sample/answers.ts), like GET /api/usage/actions.
import type { ActionsUsage } from "../actions-usage.ts";
import { daysThisMonth, INCLUDED_MINUTES, includedUsed } from "./ledger.ts";
import { sampleParam } from "./param.ts";
import { sampleRouterAccounts } from "./router-setup.ts";

// The included minutes set in Settings since the page loaded, null for the plan's usual number.
let ownMinutes: number | null = null;
export function setSampleIncludedMinutes(minutes: number | null) {
  ownMinutes = minutes;
}

/**
 * The workspace's GitHub account's minutes: one installation, so one account. The Router page's
 * `?sample=enterprise` and `?sample=personal` show an account of that kind instead,
 * `?sample=enterprise-shared` and `?sample=enterprise-trial` one judged on its enterprise's minutes,
 * `?sample=strict` and `?sample=strict-stale` one GitHub refused after a read 2 or 8 hours ago,
 * `?sample=own-minutes` one whose included minutes the workspace set, and `?sample=default` none.
 */
export function sampleActionsUsage(): ActionsUsage {
  const sample = sampleParam();
  if (sample === "default") return { accounts: [] };
  if (
    sample === "enterprise" ||
    sample === "enterprise-shared" ||
    sample === "enterprise-trial" ||
    sample === "personal"
  )
    return { accounts: sampleRouterAccounts(sample) };
  const now = new Date();
  const cycleStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const refused = sample === "strict" || sample === "strict-stale";
  const minutesAgo = refused ? (sample === "strict" ? 120 : 480) : 6;
  const readAt = new Date(now.getTime() - minutesAgo * 60_000).toISOString();
  const resetsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  const own = ownMinutes ?? (sample === "own-minutes" ? 5000 : null);
  const quotaMinutes = own ?? INCLUDED_MINUTES.github;
  // At this month's pace so far, when the included minutes run out, if they do before the 1st.
  const usedMinutes = includedUsed("github").minutes;
  const minutesPerDay = Math.max(1, Math.round(usedMinutes / daysThisMonth(now)));
  const daysLeft = (Date.parse(resetsAt) - now.getTime()) / 86_400_000;
  const runsOutIn = (quotaMinutes - usedMinutes) / minutesPerDay;
  const projectedMinutes = Math.round(usedMinutes + minutesPerDay * daysLeft);
  // As the API's minutes-projection.ts sorts them.
  const outlook =
    runsOutIn <= 0
      ? "over"
      : runsOutIn < daysLeft
        ? "runs_out"
        : projectedMinutes <= quotaMinutes * 0.75
          ? "surplus"
          : "on_track";
  const inDays = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();
  const base = {
    accountType: "Organization",
    grossAmount: 0,
    budget: { amountUsd: 0, preventFurtherUsage: true },
    cycleStart,
    readAt,
    spendApp: true,
    enterprise: null,
  };
  return {
    accounts: [
      {
        ...base,
        installationId: 1,
        accountLogin: "acme",
        ...(refused
          ? { status: "not_available", reason: "missing_permission" }
          : { status: "ok", reason: null }),
        plan: "free",
        quotaMinutes,
        includedMinutes: { plan: "free", default: INCLUDED_MINUTES.github, own },
        usedMinutes,
        netAmount: 0,
        overageAmount: 0,
        burnRatePerHour: Math.max(1, Math.round(minutesPerDay / 10)),
        projection: {
          outlook,
          minutesPerDay,
          projectedMinutes,
          runsOutAt: outlook === "runs_out" ? inDays(runsOutIn) : null,
          resetsAt,
        },
      },
    ],
  };
}
