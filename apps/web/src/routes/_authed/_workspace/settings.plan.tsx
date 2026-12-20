import { createFileRoute, redirect } from "@tanstack/react-router";
import { PageHeader } from "@/components/page-header";
import { api } from "@/lib/api";
import type { PlanUsage } from "@/lib/usage";
import { PlanCards } from "@/features/billing/plan-cards";

// The plan lives here until paid plans launch (the `billing` flag); then it's Billing's Plan tab.
export const Route = createFileRoute("/_authed/_workspace/settings/plan")({
  // Back from Stripe Checkout with ?checkout=done (routes/billing.ts in the API).
  validateSearch: (search: Record<string, unknown>): { checkout?: "done" } =>
    search.checkout === "done" ? { checkout: "done" } : {},
  beforeLoad: ({ context, search }) => {
    if (context.flags.billing)
      throw redirect({ to: "/billing", search: { view: "plan", ...search } });
  },
  // Through api() here, not lib/usage: a route's loader is part of the first load.
  loader: () => api<PlanUsage>("/usage/plan"),
  component: PlanSettingsPage,
});

function PlanSettingsPage() {
  const usage = Route.useLoaderData();
  const { checkout } = Route.useSearch();
  return (
    <section>
      <PageHeader title="Plan">Your workspace's plan, limits, and usage this month.</PageHeader>
      <PlanCards usage={usage} checkout={checkout} />
    </section>
  );
}
