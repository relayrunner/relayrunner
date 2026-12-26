import { Outlet, createRootRoute, redirect } from "@tanstack/react-router";
import { PageNotFound } from "@/components/page-message";

export const Route = createRootRoute({
  beforeLoad: ({ location }) => {
    // The demo leaves out operators' and providers' own pages, and the ones around signing in.
    if (
      import.meta.env.DEMO &&
      /^\/(admin|provider|login|agree|device|welcome|agents|evaluate)(\/|$)/.test(location.pathname)
    )
      throw redirect({ to: "/overview" });
  },
  // A skeleton shown here would cover the whole app, sidebar and all, until the page has loaded.
  pendingMs: Infinity,
  component: () => <Outlet />,
  // Outside the app's layout, such as a path no page has, it fills the window.
  notFoundComponent: () => <PageNotFound className="min-h-screen" />,
});
