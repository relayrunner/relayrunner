// What to do next, at the top of a provider's page before any job has run there.
import { providerPlans } from "@relayrunner/providers";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { providerInfo } from "@/lib/provider-catalog";
import type { Fact } from "./facts";

const waysIn = (facts: Fact[]) =>
  facts.filter(({ key }) => key === "subscription" || key === "byok" || key === "balance");

/**
 * Whether connecting it is all there is to do, so the page leaves the rest of the connection out:
 * nothing pays for it yet. Where GitHub can't say, the rest stays, since it may be connected.
 */
export const onlyConnecting = (facts: Fact[]) => needsConnecting(facts) && !unsure(facts);

const unsure = (facts: Fact[]) => facts.some((fact) => fact.unknown);

// RelayRunner's own account runs some providers, with nothing to connect.
function needsConnecting(facts: Fact[]) {
  const ways = waysIn(facts);
  return ways.length > 0 && !ways.some((fact) => fact.done);
}

/** The one thing to do next before jobs can run there: connect it, then put it in the Router. */
export function NextStep({
  provider,
  facts,
  manager,
  onManage,
}: {
  provider: string;
  facts: Fact[];
  manager: boolean;
  onManage: () => void;
}) {
  const { name, setup } = providerInfo(provider);
  const connectUrl = providerPlans(provider)?.connectUrl;
  const router = facts.find(({ key }) => key === "router");
  if (!router) return null;
  // In the Router already: whoever added it there has most likely connected it.
  if (router.done && unsure(facts)) return null;
  if (needsConnecting(facts)) {
    const buttons = waysIn(facts).flatMap(({ key }, i) => {
      const variant = i ? "outline" : "default";
      if (key === "subscription")
        return connectUrl ? (
          <Button key={key} asChild variant={variant}>
            <a href={connectUrl} target="_blank" rel="noreferrer">
              Connect
              <ArrowUpRightIcon aria-hidden />
            </a>
          </Button>
        ) : (
          []
        );
      if (!manager) return [];
      return key === "byok" ? (
        <Button key={key} variant={variant} onClick={onManage}>
          Add your key
        </Button>
      ) : (
        <Button key={key} asChild variant={variant}>
          <Link to="/billing">Add funds</Link>
        </Button>
      );
    });
    return (
      <StepCard title={`Connect ${name}`} text={setup}>
        {buttons}
      </StepCard>
    );
  }
  if (router.done) return null;
  return (
    <StepCard title={`Add ${name} to your router`} text={router.value}>
      <Button asChild>
        <Link to="/router">Open Router</Link>
      </Button>
    </StepCard>
  );
}

function StepCard({
  title,
  text,
  children,
}: {
  title: string;
  text: string | null | undefined;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-wrap items-center gap-x-6 gap-y-4 rounded-xl border bg-card p-5">
      {/* On a phone the buttons drop under the text rather than squeezing it. */}
      <div className="grid min-w-60 flex-1 gap-1">
        <h2 className="font-semibold">{title}</h2>
        {text && <p className="text-sm text-muted-foreground">{text}</p>}
      </div>
      <div className="flex flex-wrap gap-2">{children}</div>
    </section>
  );
}
