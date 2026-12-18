// A provider page's Disconnect row: takes the provider out of every runner order, puts auto jobs
// that tried it first back on the order, and deletes its token. Past jobs and usage stay, so the
// reports keep counting them. The dialog reads what would change first, so nobody is surprised.
import type { ProviderDisconnect } from "@relayrunner/api-types";
import { ArrowUpRightIcon, UnplugIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorText } from "@/lib/api";
import { plural } from "@/lib/job-times";
import { providerInfo } from "@/lib/provider-catalog";
import { disconnectProvider, previewDisconnect } from "@/lib/provider-connections";
import { Row } from "./row";

/**
 * The orders a provider's steps are in, by repository (null for the workspace's): "the runner
 * order and 2 repos' own orders". Activity says the same.
 */
export function ordersText(repositories: (string | null)[], routers: string[] = []) {
  const repos = repositories.filter((repo) => repo !== null).length;
  return [
    ...(repositories.includes(null) ? ["the runner order"] : []),
    ...(repos > 0 ? [repos === 1 ? "1 repo's own order" : `${repos} repos' own orders`] : []),
    ...(routers.length > 0
      ? [
          routers.length === 1
            ? `the ${routers[0]} router config`
            : `${routers.length} router configs`,
        ]
      : []),
  ].join(" and ");
}

export function DisconnectRow({
  workspaceId,
  provider,
  appInstalled,
  appsUrl,
  onDisconnected,
}: {
  workspaceId: string;
  provider: string;
  /** Its GitHub App is installed, so jobs naming its labels directly still run there. */
  appInstalled: boolean;
  /** The GitHub page listing the account's installed apps. */
  appsUrl: string;
  onDisconnected: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { name } = providerInfo(provider);
  return (
    <Row title="Disconnect" detail="Stop using it. Past jobs and usage stay in your reports.">
      <Button variant="outline" size="sm" className="w-fit" onClick={() => setOpen(true)}>
        <UnplugIcon />
        Disconnect {name}
      </Button>
      {open && (
        <DisconnectDialog
          workspaceId={workspaceId}
          provider={provider}
          appInstalled={appInstalled}
          appsUrl={appsUrl}
          onClose={() => setOpen(false)}
          onDisconnected={() => {
            setOpen(false);
            onDisconnected();
          }}
        />
      )}
    </Row>
  );
}

function DisconnectDialog({
  workspaceId,
  provider,
  appInstalled,
  appsUrl,
  onClose,
  onDisconnected,
}: {
  workspaceId: string;
  provider: string;
  appInstalled: boolean;
  appsUrl: string;
  onClose: () => void;
  onDisconnected: () => void;
}) {
  const { name } = providerInfo(provider);
  const [plan, setPlan] = useState<ProviderDisconnect | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    previewDisconnect(workspaceId, provider)
      .then((next) => live && setPlan(next))
      .catch((caught: unknown) => live && setError(errorText(caught)));
    return () => {
      live = false;
    };
  }, [workspaceId, provider]);

  async function confirm() {
    setPending(true);
    setError(null);
    try {
      await disconnectProvider(workspaceId, provider);
      onDisconnected();
    } catch (caught) {
      setError(errorText(caught));
      setPending(false);
    }
  }

  const blocked = plan?.orders.filter((order) => order.lastOn) ?? [];
  const only = plan?.pinnedJobs.filter((job) => job.only) ?? [];
  const changes = plan && [
    ...(plan.orders.length
      ? [
          `Its steps leave ${ordersText(
            plan.orders.filter((o) => !o.router).map((o) => o.repository),
            plan.orders.flatMap((o) => (o.router ? [o.router] : [])),
          )}, so the Router stops sending it jobs.`,
        ]
      : []),
    ...(plan.firstJobs
      ? [
          `${plural(plan.firstJobs, "job")} set to try it first ${plan.firstJobs === 1 ? "goes" : "go"} back to the order as it is.`,
        ]
      : []),
    ...(plan.account ? [`The token or sign-in kept for ${name} is deleted.`] : []),
  ];

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Disconnect {name}?</DialogTitle>
          <DialogDescription>
            Jobs that already ran on {name} stay in History, Usage and this page.
          </DialogDescription>
        </DialogHeader>
        {plan && (
          <div className="grid gap-3 text-sm">
            {changes && changes.length > 0 ? (
              <ul className="grid list-disc gap-1 pl-5">
                {changes.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : (
              <p>Nothing in this workspace uses {name} now.</p>
            )}
            {only.length > 0 && (
              <div className="grid gap-1">
                <p>
                  {only.length === 1 ? "This job's relay names" : "These jobs' relays name"} only{" "}
                  {name} labels, so {only.length === 1 ? "it" : "they"} can't route until you change
                  the relay:
                </p>
                <ul className="grid gap-0.5 text-muted-foreground">
                  {only.map((job) => (
                    <li key={`${job.repository}/${job.workflow}/${job.job}`}>
                      {job.repository} › {job.workflow ?? job.job}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {appInstalled && (
              <p className="text-muted-foreground">
                Its GitHub App stays installed, so jobs that use its labels in <code>runs-on</code>{" "}
                still run there.{" "}
                <a
                  href={appsUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 text-go hover:text-go-hover"
                >
                  Uninstall it on GitHub
                  <ArrowUpRightIcon aria-hidden className="size-3" />
                </a>
              </p>
            )}
            {blocked.length > 0 && (
              <p role="alert" className="text-destructive">
                {name} is the only step turned on in{" "}
                {blocked
                  .map((order) =>
                    order.router
                      ? `the ${order.router} router config`
                      : order.repository
                        ? `${order.repository}'s own order`
                        : "the runner order",
                  )
                  .join(", ")}
                . Add or turn on another step there first.
              </p>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => void confirm()}
            disabled={pending || !plan || blocked.length > 0}
          >
            Disconnect
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
