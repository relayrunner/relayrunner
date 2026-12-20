import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { authDisabled } from "@/lib/auth-client";
import { consoleApi } from "@/lib/provider-account";
import { isKnownProvider } from "@/lib/provider-catalog";
import { isOperator } from "@/lib/roles";

// The provider console: the pages a provider's team uses to run its listing on RelayRunner (Listing
// and Pricing). The workspace layout swaps the sidebar for the console's own nav under /provider,
// the way Settings does. The workspace linked to a provider (Admin › Providers) opens its own, and
// operators open any provider's, linked or not; anyone else lands on Runners.
export const Route = createFileRoute("/_authed/_workspace/provider/$provider")({
  beforeLoad: ({ context, params }) => {
    const own = context.current.provider;
    // Links from before the console named its provider: /provider/listing and /provider/pricing.
    if (own && (params.provider === "listing" || params.provider === "pricing")) {
      throw redirect({
        to: `/provider/$provider/${params.provider}`,
        params: { provider: own },
        replace: true,
      });
    }
    const operator = authDisabled || isOperator(context.user);
    const allowed =
      params.provider === own ||
      (operator &&
        isKnownProvider(params.provider) &&
        !["github", "other"].includes(params.provider));
    if (!allowed) throw redirect({ to: "/overview" });
    return {
      consoleApi: consoleApi(params.provider, own),
      // An operator working on a provider their workspace doesn't speak for.
      operatorConsole: params.provider !== own,
    };
  },
  component: Outlet,
});
