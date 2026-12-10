import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "@/lib/api";
import type { PlanUsage } from "@/lib/usage";
import { monthName, PlanMeters, planDetails } from "@/components/plan-usage";

export const Route = createFileRoute("/_authed/_workspace/settings/plan")({
  // Through api() here, not lib/usage: a route's loader is part of the first load.
  loader: () => api<PlanUsage>("/usage/plan"),
  component: PlanSettingsPage,
});

function PlanSettingsPage() {
  const usage = Route.useLoaderData();

  return (
    <section>
      <PageHeader className="max-w-3xl" title="Plan">
        Your workspace's plan, limits, and usage this month.
      </PageHeader>
      <div className="grid max-w-3xl gap-4">
        <Card className="py-4">
          <CardHeader className="px-4">
            <CardTitle className="text-sm">{usage.name} plan</CardTitle>
            <CardDescription>
              {[planDetails(usage), usage.plan === "free" && FREE_NOTE].filter(Boolean).join(" ")}
            </CardDescription>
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

const FREE_NOTE = "Paid plans are coming soon for high volume usage, in addition to the free plan.";
