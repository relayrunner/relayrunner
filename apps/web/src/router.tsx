import { createRouter } from "@tanstack/react-router";
import { RouteError } from "./components/error-boundary";
import { AppPending } from "./components/app-pending";
import { PagePending } from "./components/page-pending";
import { loadsNewBuild } from "./lib/build";
import { queryClient } from "./lib/query";
import { setOnSavedChange } from "./lib/saved-shell";
import { forgetSession, isWorkspacePage, setOnSessionChange } from "./lib/session";
import { clearWorkspaceCaches } from "./lib/workspace-cache";
import { routeTree } from "./routeTree.gen";

// A `getRouter` factory is the shape TanStack Start expects in src/router.tsx,
// so moving from this SPA to Start later keeps this file as-is.
export function getRouter() {
  const router = createRouter({
    routeTree,
    // "/", or "/demo/" in the public demo (vite.config.ts).
    basepath: import.meta.env.BASE_URL,
    defaultPreload: "intent",
    scrollRestoration: true,
    // Every route gets its own error boundary, so one page failing leaves the rest of the app up.
    defaultErrorComponent: RouteError,
    // Skip the skeleton on fast navigations and replace it as soon as the page is ready.
    defaultPendingComponent: PagePending,
    defaultPendingMs: 80,
    defaultPendingMinMs: 0,
    InnerWrap: ({ children }) => (
      <>
        <AppPending />
        {children}
      </>
    ),
  });

  // After a deploy, the next page loads from the server, so an open tab moves to the new build.
  const navigate = router.navigate.bind(router);
  router.navigate = (options) => {
    const from = router.state.location.pathname;
    const reloadDocument =
      options.reloadDocument ||
      (!options.href && loadsNewBuild(from, router.buildLocation(options as never).pathname));
    return navigate({ ...options, reloadDocument });
  };

  // The guards keep the session and workspace (lib/session.ts). Invalidating after a change,
  // such as switching workspace or changing a role, reads them fresh too. So do the pages' queries
  // (lib/query.ts): a page that reads through one, such as Runners after renaming a machine,
  // shows the change instead of its cached answer.
  const invalidate = router.invalidate.bind(router);
  router.invalidate = async (opts) => {
    forgetSession();
    await Promise.all([invalidate(opts), queryClient.invalidateQueries()]);
  };
  // A background check found the session or workspace changed: re-run the guards with the new
  // copy, which redirect if they need to. When another tab switched workspace, the pages kept
  // from the old one are dropped, and the open page waits for the new data instead of showing
  // the old data under the new workspace's name.
  setOnSessionChange((workspaceChanged) => {
    if (!workspaceChanged) return void invalidate();
    router.clearCache();
    clearWorkspaceCaches();
    void invalidate({ forcePending: true, filter: isWorkspacePage });
  });

  setOnSavedChange(() => void invalidate());

  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
