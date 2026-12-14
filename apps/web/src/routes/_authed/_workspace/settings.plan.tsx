import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api, errorText } from "@/lib/api";
import { useLiveRefresh } from "@/lib/live-refresh";
import { canManage } from "@/lib/roles";
import { useFlag } from "@/lib/use-flag";
import type { PlanUsage } from "@/lib/usage";
import { monthName, PlanMeters, planDetails } from "@/components/plan-usage";

export const Route = createFileRoute("/_authed/_workspace/settings/plan")({
  // Back from Stripe Checkout with ?checkout=done (routes/billing.ts in the API).
  validateSearch: (search: Record<string, unknown>): { checkout?: "done" } =>
    search.checkout === "done" ? { checkout: "done" } : {},
  // Through api() here, not lib/usage: a route's loader is part of the first load.
  loader: () => api<PlanUsage>("/usage/plan"),
  component: PlanSettingsPage,
});

function PlanSettingsPage() {
  const usage = Route.useLoaderData();
  const { checkout } = Route.useSearch();
  const { role } = Route.useRouteContext().current;
  const billing = useFlag("billing") && canManage(role);
  // Stripe's webhook changes the plan a moment after Checkout, so look again until it has.
  const waiting = checkout === "done" && usage.plan === "free";
  const router = useRouter();
  useLiveRefresh(() => router.invalidate(), { intervalMs: 3000, enabled: waiting });

  const note = waiting
    ? "Payment received. Your plan changes in a moment."
    : usage.plan === "free" && !billing
      ? FREE_NOTE
      : "";

  return (
    <section>
      <PageHeader className="max-w-3xl" title="Plan">
        Your workspace's plan, limits, and usage this month.
      </PageHeader>
      <div className="grid max-w-3xl gap-4">
        <Card className="py-4">
          <CardHeader className="flex flex-wrap items-center justify-between gap-3 px-4">
            <div className="grid gap-1.5">
              <CardTitle className="text-sm">{usage.name} plan</CardTitle>
              <CardDescription>
                {[planDetails(usage), note].filter(Boolean).join(" ")}
              </CardDescription>
            </div>
            {billing && <BillingButtons usage={usage} />}
          </CardHeader>
        </Card>
        <Card className="py-4">
          <CardHeader className="px-4">
            <CardTitle className="text-sm">{monthName(usage.meter.month)}</CardTitle>
            <CardDescription>
              Monthly counts reset on the 1st and daily counts at midnight (UTC).
            </CardDescription>
          </CardHeader>
          <CardContent className="px-4">
            <PlanMeters usage={usage} />
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

/** Upgrade on free, Manage billing once the workspace has a Stripe customer. Both open Stripe. */
function BillingButtons({ usage }: { usage: PlanUsage }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open(path: string, body: object = {}) {
    setPending(true);
    setError(null);
    try {
      const { url } = await api<{ url: string }>(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      window.location.assign(url);
    } catch (caught) {
      setError(errorText(caught));
      setPending(false);
    }
  }

  return (
    <div className="grid justify-items-end gap-1">
      <div className="flex gap-2">
        {usage.billingAccount && (
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => open("/billing/portal")}
          >
            Manage billing
          </Button>
        )}
        {usage.plan === "free" && (
          <Button
            size="sm"
            disabled={pending}
            onClick={() => open("/billing/checkout", { plan: "paid" })}
          >
            Upgrade
          </Button>
        )}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

const FREE_NOTE = "Paid plans are coming soon for high volume usage, in addition to the free plan.";
