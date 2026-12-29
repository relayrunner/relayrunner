import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { githubInstallHref } from "@/lib/github";
import type { Installation } from "@/lib/workspace";

/** A thin bar over every page once the App is uninstalled, until it's installed again. */
export function InactiveBanner({ installation }: { installation: Installation }) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-run-edge bg-run/15 px-4 py-2 text-[13px] sm:px-8"
    >
      <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-run" />
      <p className="min-w-0 flex-1 basis-60">
        <span className="font-medium">This workspace is inactive.</span> The GitHub App was
        uninstalled from {installation.accountLogin}, so jobs aren't routed. Your settings and
        history are still here.
      </p>
      <Button asChild variant="outline" size="xs">
        <a href={githubInstallHref("/settings/github")}>Install again</a>
      </Button>
    </div>
  );
}
