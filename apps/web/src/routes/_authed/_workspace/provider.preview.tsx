import { createFileRoute } from "@tanstack/react-router";
import { EyeIcon } from "lucide-react";
import {
  loadProviderPage,
  ProviderView,
  validateSearch,
} from "@/routes/_authed/_workspace/providers.$provider";

// PROTOTYPE: the provider's own page as people who route jobs see it, so the team can check the
// listing after editing it. Recent evaluations are left out, since they belong to this workspace.
export const Route = createFileRoute("/_authed/_workspace/provider/preview")({
  validateSearch,
  loaderDeps: ({ search }) => search,
  loader: ({ context, deps }) => loadProviderPage(context.current.provider!, deps),
  component: Preview,
});

function Preview() {
  const loaded = Route.useLoaderData();
  if (!loaded) return null;
  return (
    <div className="grid gap-6">
      <p className="flex max-w-5xl items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-sm text-muted-foreground">
        <EyeIcon aria-hidden className="size-4 shrink-0" />
        This is your page as people who route jobs see it. Edits on Listing and Pricing show here
        right away.
      </p>
      <ProviderView first={loaded.report} unused={loaded.unused} preview />
    </div>
  );
}
