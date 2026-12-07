import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowRightIcon, CircleCheckIcon, CircleDashedIcon } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { PRICE_URL } from "@/features/provider-console/sample";
import { providerInfo } from "@/lib/provider-catalog";

// PROTOTYPE: the provider console's landing page: the three steps that get a provider taking jobs.
export const Route = createFileRoute("/_authed/_workspace/provider/")({
  component: Setup,
});

const STEPS = [
  {
    done: true,
    title: "Claim the listing",
    detail: "Your team manages Groundbox's listing from this workspace.",
    to: "/provider/listing",
  },
  {
    done: true,
    title: "Publish a price file",
    detail: `Read daily from ${new URL(PRICE_URL).host}, which also verifies the domain.`,
    to: "/provider/pricing",
  },
  {
    done: false,
    title: "Start runners from a webhook",
    detail:
      "Receive a JIT config for each job and start a runner with it, instead of a GitHub App.",
    to: "/provider/webhooks",
  },
] as const;

function Setup() {
  const { current } = Route.useRouteContext();
  const name = providerInfo(current.provider!).name;
  return (
    <section className="max-w-3xl">
      <PageHeader
        title="Set up"
        action={
          <Badge variant="go" className="text-sm">
            <span className="size-1.5 rounded-full bg-go" />
            Listed
          </Badge>
        }
      >
        Three steps get {name} ready to take jobs from RelayRunner. Each one opens the page where
        you do it.
      </PageHeader>

      <Card className="gap-0 divide-y divide-border py-0">
        {STEPS.map((step) => (
          <Link
            key={step.title}
            to={step.to}
            className="group flex items-start gap-3 px-4 py-3.5 text-sm transition-colors hover:bg-accent/40"
          >
            {step.done ? (
              <CircleCheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-go" />
            ) : (
              <CircleDashedIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-blue-600" />
            )}
            <span className="grid flex-1 gap-0.5">
              <span className="font-medium">{step.title}</span>
              <span className="text-muted-foreground">{step.detail}</span>
            </span>
            <ArrowRightIcon
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
            />
          </Link>
        ))}
      </Card>
    </section>
  );
}
