// Reading a feature flag on a page (lib/flags.tsx loads them). Its own module so pages that check a
// flag don't share lib/flags with the first load, which would split it into a chunk of its own.
import { useRouteContext } from "@tanstack/react-router";
import type { FlagKey } from "@relayrunner/api-types";
import type { ReactNode } from "react";

/** Whether `key` is on for the signed-in user in the active workspace. Pages under the workspace layout only. */
export function useFlag(key: FlagKey): boolean {
  return useRouteContext({
    from: "/_authed/_workspace",
    select: (context) => context.flags[key] ?? false,
  });
}

/**
 * Renders `children` only while flag `name` is on, else `fallback` (nothing by default).
 * @public
 */
export function Flag({
  name,
  children,
  fallback = null,
}: {
  name: FlagKey;
  children: ReactNode;
  fallback?: ReactNode;
}) {
  return useFlag(name) ? children : fallback;
}
