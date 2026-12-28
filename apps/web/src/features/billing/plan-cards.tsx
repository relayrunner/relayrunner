import { useRouteContext, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api, errorText } from "@/lib/api";
import { useLiveRefresh } from "@/lib/live-refresh";
import { canManage } from "@/lib/roles";
import { revalidateWorkspace } from "@/lib/session";
import { useFlag } from "@/lib/use-flag";
import type { PlanUsage } from "@/lib/usage";
import { exact } from "@/lib/utils";
import { monthName, PlanMeters, planDetails, planTitle } from "@/components/plan-usage";

/** The workspace's plan, limits and usage this month, in Billing or Settings. */
export function PlanCards({ usage, checkout }: { usage: PlanUsage; checkout?: "done" }) {
  const { role, trial } = useRouteContext({
    from: "/_authed/_workspace",
    select: (c) => c.current,
  });
  const launched = useFlag("billing");
  const billing = launched && canManage(role);
  // Stripe's webhook changes the plan a moment after Checkout, so look again until it has.
  const waiting = checkout === "done" && usage.upgrade !== null;
  const router = useRouter();
  useLiveRefresh(() => router.invalidate(), { intervalMs: 3000, enabled: waiting });
  // Subscribing ends the trial, so the bar over the other pages goes too.
  const trialChanged = usage.trial !== !!trial;
  useEffect(() => {
    if (trialChanged) void revalidateWorkspace();
  }, [trialChanged]);

  return (
    <div className="grid gap-4">
      <Card className="py-4">
        <CardHeader className="flex flex-wrap items-center justify-between gap-3 px-4">
          <div className="grid gap-1.5">
            <CardTitle className="text-sm">{planTitle(usage)}</CardTitle>
            <CardDescription>
              {[planDetails(usage), planNote(usage, { waiting, launched, billing })]
                .filter(Boolean)
                .join(" ")}
            </CardDescription>
          </div>
          {billing && <BillingButtons usage={usage} waiting={waiting} />}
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
  );
}

/** Upgrade on free, Subscribe during a trial, Manage billing once the workspace has a Stripe customer. Both open Stripe. */
function BillingButtons({ usage, waiting }: { usage: PlanUsage; waiting: boolean }) {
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
        {usage.upgrade && !waiting && (
          <Button
            size="sm"
            disabled={pending}
            onClick={() => open("/billing/checkout", { plan: "paid" })}
          >
            {usage.trial ? "Subscribe" : "Upgrade"}
          </Button>
        )}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** What to say about changing plans, or "" when there's nothing to. */
function planNote(
  usage: PlanUsage,
  { waiting, launched, billing }: { waiting: boolean; launched: boolean; billing: boolean },
) {
  if (waiting) return "Your subscription is starting. This page updates in a moment.";
  if (!usage.upgrade) return "";
  if (usage.trial) return launched ? trialNote(usage.upgrade, billing) : "";
  if (!launched) return FREE_NOTE;
  return billing ? upgradeNote(usage.upgrade) : memberNote(usage.upgrade);
}

/** How to stay on the plan after a trial, and when paying for it starts. */
function trialNote({ name, firstCharge }: NonNullable<PlanUsage["upgrade"]>, billing: boolean) {
  if (!billing) return `An owner or admin can subscribe to stay on ${name}.`;
  const pay = firstCharge
    ? "Your first payment is when the trial ends."
    : "Your first payment is when you subscribe.";
  return `Subscribe to stay on ${name}. ${pay} You'll see the monthly price first.`;
}

/** What Upgrade gets the workspace. The price is on Stripe's page, since Stripe owns prices. */
function upgradeNote({ name, limits }: NonNullable<PlanUsage["upgrade"]>) {
  const past = limits.relaysPerDaySoft ? " Your jobs keep routing if you go past that." : "";
  return `Upgrade to ${name} for ${relaysADay(limits)}.${past} You'll see the monthly price before you pay.`;
}

/** The same for someone who can't upgrade the workspace themselves. */
const memberNote = ({ name, limits }: NonNullable<PlanUsage["upgrade"]>) =>
  `An owner or admin can upgrade to ${name} for ${relaysADay(limits)}.`;

const relaysADay = ({ relaysPerDay }: PlanUsage["limits"]) =>
  relaysPerDay === null
    ? "as many relays a day as you need"
    : `${exact(relaysPerDay)} relays a day`;

const FREE_NOTE = "Paid plans are coming soon for high volume usage, in addition to the free plan.";
