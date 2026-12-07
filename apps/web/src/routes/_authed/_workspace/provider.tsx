import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { authDisabled } from "@/lib/auth-client";
import { isKnownProvider } from "@/lib/provider-catalog";
import { isOperator } from "@/lib/roles";
import { textParam } from "@/lib/search-params";

// The provider console: the pages a provider's team uses to run its listing on RelayRunner (Listing
// and Pricing). The workspace layout swaps the sidebar for the console's own nav under /provider,
// the way Settings does. The workspace linked to a provider (Admin › Providers) has its own, and an
// operator opens any provider's with `?provider=<id>`; anyone else lands on Runners.
export const Route = createFileRoute("/_authed/_workspace/provider")({
  validateSearch: (search: Record<string, unknown>): { provider?: string } => ({
    provider: textParam(search.provider),
  }),
  beforeLoad: ({ context, search }) => {
    const operator = authDisabled || isOperator(context.user);
    const named = operator && search.provider && isKnownProvider(search.provider);
    const consoleProvider = named ? search.provider! : context.current.provider;
    if (!consoleProvider) throw redirect({ to: "/runners" });
    return { consoleProvider };
  },
  component: Outlet,
});
