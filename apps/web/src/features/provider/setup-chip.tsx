import { Link } from "@tanstack/react-router";
import { CheckIcon, CircleDashedIcon, TriangleAlertIcon } from "lucide-react";
import { providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";
import type { SetupStatus } from "./setup";

/** Done, or still to do. */
export function Mark({ done }: { done: boolean }) {
  return done ? (
    <CheckIcon aria-hidden className="size-4 shrink-0 text-go" />
  ) : (
    <CircleDashedIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
  );
}

const CHIP =
  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap";

/**
 * "Connected", or how many of its setup steps are done, beside the provider's name. When the
 * provider stopped accepting its token, "Reconnect" instead, linking to the Connection panel.
 */
export function SetupChip({ provider, status }: { provider: string; status: SetupStatus }) {
  if (status.rejected)
    return (
      <Link
        to="/providers/$provider"
        params={{ provider }}
        search={{ view: "connection" }}
        className={cn(CHIP, "border-run/40 text-run hover:bg-run/10")}
        title={`${providerInfo(provider).name} stopped accepting the token. Paste a new one or sign in again.`}
      >
        <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
        Reconnect
      </Link>
    );
  const done = status.done === status.total;
  return (
    <span className={cn(CHIP, done ? "text-foreground" : "border-dashed text-muted-foreground")}>
      <Mark done={done} />
      {done ? "Connected" : `Set up ${status.done} of ${status.total}`}
    </span>
  );
}
