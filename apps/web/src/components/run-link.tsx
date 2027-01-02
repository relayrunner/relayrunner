import { Link, type LinkProps, useLocation } from "@tanstack/react-router";
import { CLOSED_PANELS } from "@/lib/panels";
import { runParam, type RunIds } from "@/lib/runs";

/**
 * A link that opens a run, or one of its jobs, in History's panel. On History it's a search change
 * on the page already loaded, keeping its filters, so there's nothing to preload. From another page
 * it opens History on that run, and a runner's or workflow's panel closes.
 */
export function RunLink({
  run,
  job,
  ...props
}: { run: RunIds; job?: number } & Omit<LinkProps, "to" | "from" | "search"> & {
    className?: string;
    onPointerEnter?: () => void;
    onPointerLeave?: () => void;
    onFocus?: () => void;
    "aria-current"?: "true";
  }) {
  const onHistory = useLocation({ select: (location) => location.pathname === "/history" });
  return (
    <Link
      from="/history"
      to="/history"
      search={(prev) => ({
        ...(onHistory ? prev : {}),
        ...CLOSED_PANELS,
        run: runParam(run),
        job,
      })}
      preload={false}
      {...props}
    />
  );
}
