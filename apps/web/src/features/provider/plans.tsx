// The right rail of a provider page, under how it's set up: its plans, and its own pages.
import { type ProviderPlan, providerPlans } from "@relayrunner/providers";
import { ArrowUpRightIcon } from "lucide-react";
import { useState } from "react";
import { providerInfo } from "@/lib/provider-catalog";
import { MoreButton } from "./machines";

const FIRST = 3;

const feeText = ({ feeUsd }: ProviderPlan) => {
  if (feeUsd === undefined) return "";
  if (feeUsd === null) return "Contact sales";
  return feeUsd ? `$${feeUsd.toLocaleString("en-US")}/mo` : "No fee";
};

/** Every plan it sells for GitHub Actions, the first few until asked. Nothing when it has none. */
export function Plans({ provider }: { provider: string }) {
  const [all, setAll] = useState(false);
  const plans = providerPlans(provider)?.plans;
  if (!plans?.length) return null;
  const rest = plans.length - FIRST;
  return (
    <div className="grid gap-3 border-t pt-6">
      <h2 className="font-semibold">Plans</h2>
      <ul className="grid gap-3">
        {(all ? plans : plans.slice(0, FIRST)).map((plan) => (
          <li key={plan.name} className="grid gap-0.5">
            <span className="flex items-baseline justify-between gap-3">
              <span>{plan.name}</span>
              <span className="text-muted-foreground tabular-nums">{feeText(plan)}</span>
            </span>
            <span className="text-xs text-muted-foreground">{plan.included}</span>
          </li>
        ))}
      </ul>
      {rest > 0 && (
        <MoreButton onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${rest} more`}
        </MoreButton>
      )}
    </div>
  );
}

export function ProviderLinks({ provider }: { provider: string }) {
  const { dashboardUrl, docsUrl } = providerInfo(provider);
  const links = [
    ["Dashboard", dashboardUrl],
    ["Docs", docsUrl],
    ["Pricing", providerPlans(provider)?.source],
  ].filter((link): link is [string, string] => !!link[1]);
  if (!links.length) return null;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 border-t pt-6">
      {links.map(([label, href]) => (
        <a
          key={label}
          href={href}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
        >
          {label}
          <ArrowUpRightIcon aria-hidden className="size-3.5" />
        </a>
      ))}
    </div>
  );
}
