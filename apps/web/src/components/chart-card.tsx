import { CheckIcon, ImageIcon, LoaderCircleIcon } from "lucide-react";
import { useRouteContext, useSearch } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { CHART_CARD, CHART_CARDS, SHARE_HIDE } from "@/lib/chart-share";
import { downloadBlob } from "@/lib/table-export";

// The capture code loads on the first copy, not with the app.
const draw = (card: HTMLElement, scope: string) =>
  import("@/lib/chart-image").then((m) => m.chartImage(card, scope));

/**
 * What the image says it covers: the workspace, then the repo when the chart shows one. `repo`
 * names it where the page knows it another way; otherwise a `repo` filter in the URL does.
 */
function useScope(repo?: string) {
  const { current } = useRouteContext({ from: "/_authed/_workspace" });
  const search: { repo?: unknown } = useSearch({ strict: false });
  // A repo filter names the repo (owner/name); some pages key it by id instead.
  const named =
    repo ??
    (typeof search.repo === "string" && search.repo.includes("/") ? search.repo : undefined);
  return [current.workspace.name, named].filter(Boolean).join(" · ");
}

const LABELS = {
  idle: "Copy as image",
  drawing: "Copying image…",
  copied: "Copied",
  saved: "Saved image",
};

/**
 * Copies the chart card it sits in (marked with CHART_CARD) as a PNG with a small relayrunner.dev
 * mark, ready to paste into a chat or doc. Where the browser can't put images on the clipboard it
 * saves the file instead, named `<name>-<today>.png`. Under the card the image names the
 * workspace, and the repo when there is one (see useScope).
 */
export function CopyChart({ name, repo }: { name: string; repo?: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const scope = useScope(repo);
  const [state, setState] = useState<keyof typeof LABELS>("idle");

  async function copy() {
    const card = ref.current?.closest<HTMLElement>(CHART_CARDS);
    if (!card || state === "drawing") return;
    setState("drawing");
    const image = draw(card, scope);
    try {
      // Safari only allows the write inside the click, so it gets the image as a promise.
      await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
      setState("copied");
    } catch {
      try {
        downloadBlob(await image, name, "png");
        setState("saved");
      } catch {
        setState("idle");
        return;
      }
    }
    setTimeout(() => setState("idle"), 1500);
  }

  const label = LABELS[state];
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            ref={ref}
            {...SHARE_HIDE}
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            className="size-7 shrink-0 text-muted-foreground"
            onClick={copy}
          >
            {state === "drawing" ? (
              <LoaderCircleIcon aria-hidden className="animate-spin" />
            ) : state === "idle" ? (
              <ImageIcon aria-hidden />
            ) : (
              <CheckIcon aria-hidden />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * A chart's card: title and note over the chart, with `actions` (pickers) and a copy-as-image
 * button on the right. The image leaves the actions out. `name` starts the saved file's name.
 */
export function ChartCard({
  title,
  note,
  name,
  repo,
  actions,
  heading: Heading = "h2",
  children,
}: {
  title: ReactNode;
  note?: ReactNode;
  name: string;
  /** The repo the chart covers, when the URL's `repo` filter doesn't say. */
  repo?: string;
  actions?: ReactNode;
  heading?: "h2" | "h3";
  children: ReactNode;
}) {
  return (
    <section {...CHART_CARD} className="grid gap-3 rounded-xl border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Heading className="text-sm font-semibold">{title}</Heading>
          {note && <p className="text-sm text-muted-foreground">{note}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {actions && (
            <div {...SHARE_HIDE} className="flex flex-wrap items-center gap-2">
              {actions}
            </div>
          )}
          <CopyChart name={name} repo={repo} />
        </div>
      </div>
      {children}
    </section>
  );
}
