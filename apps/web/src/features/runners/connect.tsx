// What the Runners page shows before a workspace has a machine: the ways to add one.
import { FIXED_STATUS } from "@relayrunner/providers/catalog";
import { type RunnerKey, type RunnerStep } from "@relayrunner/runner-order";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon, LaptopIcon, XIcon } from "lucide-react";
import { type ReactNode } from "react";
import { CONNECT_COMMAND, CopyCommand } from "@/components/add-runner";
import { MacAppButton, MacAppLink, ON_MAC } from "@/components/mac-app";
import { DOCS_URL } from "@/components/site-footer";
import { GithubIcon } from "@/components/provider-logos";
import { ProviderMark } from "@/components/providers";
import { FOUND_PREVIEW, FoundRunnerRows } from "@/components/runner-card";
import { Button } from "@/components/ui/button";
import { type AddableRunner } from "@/lib/machines";
import { catalogProviders } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";

// Leads into the quiet link to the Mac app. On a Mac, only someone who has used the app sees it.
const MAC_APP_QUESTION = ON_MAC ? "Adding another Mac?" : "On a Mac?";

// Where a job goes when no self-hosted runner can take it: the first step after self-hosted.
export function fallbackAfterMachine(steps: RunnerStep[]): RunnerKey | null {
  const at = steps.findIndex((step) => step.key === "machine");
  return steps.slice(at + 1).find((step) => step.key !== "machine" && !step.skipped)?.key ?? null;
}

// No self-hosted runners yet: one line on where jobs run today, then a card for each way to add a
// runner: this computer, a runner cloud, or a self-hosted runner already on GitHub.
export function ConnectLanding({
  fallback,
  found,
  onAddFound,
  onAddExisting,
  onHide,
  usedMacApp,
}: {
  fallback: RunnerKey | null;
  /** Runners already on GitHub that could be added. */
  found: AddableRunner[];
  onAddFound: (runner: AddableRunner) => Promise<void>;
  /** Missing for members, who can't add runners from GitHub. */
  onAddExisting?: () => void;
  /** Hides these cards for a user who doesn't want a runner of their own. */
  onHide: () => void;
  /** The user has run the Mac app on some computer, so its download is a link, not the button. */
  usedMacApp: boolean;
}) {
  const offerMacApp = ON_MAC && !usedMacApp;
  const clouds = catalogProviders().filter(
    (provider) => provider.status === "live" && !FIXED_STATUS.has(provider.id),
  );
  const shown = [...clouds].sort((a, b) => Number(b.featured) - Number(a.featured)).slice(0, 3);
  const more = clouds.length - shown.length;
  return (
    <div className="grid gap-3">
      <div className="flex min-h-7 items-center gap-2 text-sm text-muted-foreground">
        {fallback === "github" && (
          <>
            <GithubIcon className="size-4 text-foreground" />
            <span>
              <span className="font-medium text-foreground">GitHub runners</span> run your jobs
              until you add a runner.
            </span>
          </>
        )}
        <Button
          variant="ghost"
          size="xs"
          className="ml-auto text-muted-foreground"
          onClick={onHide}
        >
          <XIcon aria-hidden />
          Hide
        </Button>
      </div>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3">
        <LandingCard
          icon={
            <Tile on>
              <LaptopIcon aria-hidden className="size-4" />
            </Tile>
          }
          title="Your computer"
          footer={
            !offerMacApp && (
              <>
                {MAC_APP_QUESTION} <MacAppLink />
              </>
            )
          }
        >
          {offerMacApp && <MacAppButton />}
          <CopyCommand command={CONNECT_COMMAND} />
        </LandingCard>
        <LandingCard
          icon={
            <span className="flex -space-x-1.5">
              {shown.map((provider) => (
                <ProviderMark
                  key={provider.id}
                  provider={provider.id}
                  className="ring-2 ring-card"
                />
              ))}
            </span>
          }
          title="Runner cloud"
          footer={`${shown.map((provider) => provider.name).join(", ")}${more > 0 ? ` +${more}` : ""}`}
        >
          <Button asChild variant="outline" size="sm" className="justify-self-start">
            <Link to="/providers">
              Browse providers
              <ArrowRightIcon aria-hidden />
            </Link>
          </Button>
        </LandingCard>
        {onAddExisting && (
          <LandingCard
            icon={
              <Tile>
                <GithubIcon className="size-4" />
              </Tile>
            }
            title="Self-hosted on GitHub"
          >
            {found.length > 0 && <FoundRunnerRows runners={found} onAdd={onAddFound} />}
            <Button
              variant="outline"
              size="sm"
              className="justify-self-start"
              onClick={onAddExisting}
            >
              {found.length > FOUND_PREVIEW ? `See all ${found.length}` : "Add existing runner"}
            </Button>
          </LandingCard>
        )}
      </ul>
    </div>
  );
}

// One way to add a runner, the same size as a machine card.
function LandingCard({
  icon,
  title,
  children,
  footer,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <li className="flex min-w-0 flex-col rounded-xl border bg-card">
      <div className="grid gap-3 p-4">
        <div className="flex min-h-8 items-center gap-2.5">
          {icon}
          <h3 className="text-sm font-medium">{title}</h3>
        </div>
        {children}
      </div>
      {footer && (
        <div className="mt-auto border-t px-4 py-2 text-xs text-muted-foreground">{footer}</div>
      )}
    </li>
  );
}

function Tile({ on = false, children }: { on?: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-md border",
        on ? "border-go-edge bg-go-soft text-go" : "bg-card text-ink-2",
      )}
    >
      {children}
    </span>
  );
}

// Beside other runners, for a user who hasn't connected a computer yet: the landing's command, small.
export function ConnectCard({
  onDismiss,
  usedMacApp,
}: {
  onDismiss: () => void;
  usedMacApp: boolean;
}) {
  const offerMacApp = ON_MAC && !usedMacApp;
  return (
    <article
      aria-label="Connect your computer"
      className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-dashed"
    >
      <div className="grid min-w-0 gap-2.5 px-4 pt-3 pb-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-dashed text-muted-foreground">
            <LaptopIcon aria-hidden className="size-3.5" />
          </span>
          <h3 className="min-w-0 flex-1 truncate text-sm font-medium">Run jobs on your computer</h3>
          <Button
            size="icon-sm"
            variant="ghost"
            className="-my-1 -mr-2 shrink-0 text-muted-foreground"
            aria-label="Dismiss"
            onClick={onDismiss}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
        {offerMacApp && <MacAppButton />}
        <CopyCommand command={CONNECT_COMMAND} />
        <p className="text-xs text-muted-foreground">
          {offerMacApp ? "Or run the command in a terminal. " : "Run it in a terminal. "}
          Your computer takes jobs while it's connected.
          {!offerMacApp && (
            <>
              {" "}
              {MAC_APP_QUESTION} <MacAppLink />
            </>
          )}
        </p>
      </div>
      <div className="mt-auto flex min-h-10 items-center border-t border-dashed px-4 py-2 text-xs">
        <a
          href={`${DOCS_URL}/get-started/quickstart`}
          target="_blank"
          rel="noreferrer"
          className="-mx-1 rounded-sm px-1 font-semibold text-go outline-none hover:text-go-hover focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          See the quickstart
        </a>
      </div>
    </article>
  );
}
