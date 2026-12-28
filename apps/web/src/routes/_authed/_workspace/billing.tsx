import { createFileRoute, redirect } from "@tanstack/react-router";
import { BILLING_TABS, type BillingView, billingTabs, PageTabs } from "@/components/page-tabs";
import { PageHeader } from "@/components/page-header";
import { BalanceTab } from "@/features/billing/balance-tab";
import { SpendTab } from "@/features/billing/spend-tab";
import { PlanCards } from "@/features/billing/plan-cards";
import { api } from "@/lib/api";
import { readBalance, readLedger, readSpend, type SpendMonth } from "@/lib/balance";
import { canManage } from "@/lib/roles";
import type { PlanUsage } from "@/lib/usage";

type BillingSearch = {
  view?: BillingView;
  // The Spend tab's month, YYYY-MM; this month when left out.
  month?: string;
  // Back from Stripe Checkout: a top-up, a card saved for auto top-up, or a plan (routes/balance.ts
  // and routes/billing.ts in the API).
  session_id?: string;
  setup_session_id?: string;
  checkout?: "done";
};

type Loaded =
  | { view: "balance"; balance: Awaited<ReturnType<typeof loadBalance>> }
  | { view: "spend"; spend: SpendMonth }
  | { view: "plan"; usage: PlanUsage };

const loadBalance = async () => {
  const [balance, ledger] = await Promise.all([readBalance(), readLedger()]);
  return { balance, ledger };
};

export const Route = createFileRoute("/_authed/_workspace/billing")({
  validateSearch: (search: Record<string, unknown>): BillingSearch => ({
    ...(BILLING_TABS.some((tab) => tab.value === search.view) && {
      view: search.view as BillingView,
    }),
    ...(typeof search.month === "string" &&
      /^\d{4}-\d{2}$/.test(search.month) && { month: search.month }),
    ...(typeof search.session_id === "string" && { session_id: search.session_id }),
    ...(typeof search.setup_session_id === "string" && {
      setup_session_id: search.setup_session_id,
    }),
    ...(search.checkout === "done" && { checkout: "done" as const }),
  }),
  // With neither flag on there's no Billing, as if the page didn't exist.
  beforeLoad: ({ context }) => {
    const tabs = billingTabs(context.flags, canManage(context.current.role));
    if (tabs.length === 0) throw redirect({ to: "/runners" });
    return { billingTabs: tabs };
  },
  loaderDeps: ({ search }) => ({ view: search.view, month: search.month }),
  loader: async ({ context, deps }): Promise<Loaded> => {
    const view = viewFor(context.billingTabs, deps.view);
    if (view === "plan") return { view, usage: await api<PlanUsage>("/usage/plan") };
    if (view === "spend") return { view, spend: await readSpend(deps.month) };
    return { view, balance: await loadBalance() };
  },
  component: BillingPage,
});

/** The open tab: `?view=` when its flag is on, else the first tab that is. */
function viewFor(tabs: readonly { value: BillingView }[], view: BillingView | undefined) {
  return tabs.find((tab) => tab.value === view)?.value ?? tabs[0]?.value ?? "plan";
}

function BillingPage() {
  const loaded = Route.useLoaderData();
  const { checkout } = Route.useSearch();
  const tabs = Route.useRouteContext({ select: (context) => context.billingTabs });
  return (
    <section>
      <PageHeader title="Billing" />
      {tabs.length > 1 && <PageTabs tabs={tabs} value={loaded.view} />}
      {loaded.view === "plan" ? (
        <PlanCards usage={loaded.usage} checkout={checkout} />
      ) : loaded.view === "spend" ? (
        <SpendTab spend={loaded.spend} />
      ) : (
        <BalanceTab data={loaded.balance} />
      )}
    </section>
  );
}
