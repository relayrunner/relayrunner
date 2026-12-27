import { useRouter, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { PagePending } from "@/components/page-pending";
import { readFlag } from "@/lib/stored-flag";
import { hasSavedSession, savedPart } from "@/lib/saved-shell";
import { cn } from "@/lib/utils";

// Whether the sidebar is collapsed to icons, kept per browser. Narrow screens get a top bar with a menu instead.
// The sidebar's children style themselves off its data-collapsed attribute (the sidebar group).
export const COLLAPSED_KEY = "relayrunner:sidebar:collapsed";

// Keep the loading frame and the dashboard on the same columns at every width.
export const workspaceGrid = (collapsed: boolean) =>
  cn(
    "grid min-h-screen grid-cols-1 grid-rows-[auto_1fr] lg:grid-rows-1",
    collapsed ? "lg:grid-cols-[60px_1fr]" : "lg:grid-cols-[240px_1fr]",
  );

/**
 * The app's frame while the guards wait on the API, on the first load after a deploy. Other loads
 * start from the saved copy, which is quicker than a skeleton, and someone who wasn't signed in
 * here is on their way to sign in.
 */
export function AppPending() {
  const [waits] = useState(() => hasSavedSession() && savedPart("session") === undefined);
  const router = useRouter();
  const [inApp] = useState(() => {
    const { pathname } = router.latestLocation;
    return (
      pathname === "/" ||
      router.getMatchedRoutes(pathname)[0].some((r) => r.id === "/_authed/_workspace")
    );
  });
  const drawn = useRouterState({ select: (state) => state.matches.length > 0 });
  if (!waits || !inApp || drawn) return null;
  const collapsed = readFlag(COLLAPSED_KEY);
  return (
    <div className={workspaceGrid(collapsed)}>
      <div
        aria-hidden
        className="border-b border-sidebar-border bg-sidebar px-3 py-2 lg:border-r lg:border-b-0 lg:py-5"
      >
        <div className="animate-pulse">
          <div className="h-9 w-40 max-w-full rounded-lg bg-muted" />
          <div className="mt-7 hidden gap-3.5 lg:grid">
            {Array.from({ length: 9 }, (_, i) => (
              <div key={i} className="h-5 rounded bg-muted" />
            ))}
          </div>
        </div>
      </div>
      <main className="min-w-0 p-4 sm:p-8">
        <PagePending />
      </main>
    </div>
  );
}
