import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";

// The provider console: the pages a provider's team uses to run its listing on RelayRunner (Listing
// and Pricing). The workspace layout swaps the sidebar for the console's own nav under /provider,
// the way Settings does. Only the workspace linked to a provider (Admin › Providers) has it; anyone
// else lands on Runners.
export const Route = createFileRoute("/_authed/_workspace/provider")({
  beforeLoad: ({ context }) => {
    if (!context.current.provider) throw redirect({ to: "/runners" });
  },
  component: Outlet,
});
