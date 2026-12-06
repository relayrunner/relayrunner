// LOCAL DESIGN PROTOTYPE ONLY (not for commit): lighter "Couldn't route" in the Router rail, `?rail=o|p|q|r|r-open`.
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronRightIcon, ServerIcon, ShieldAlertIcon } from "lucide-react";
import { useState } from "react";
import { ProviderMark } from "@/components/providers";
import { RouteOutcomesCard } from "@/components/route-outcomes";
import { timeAgo } from "@/lib/activity";
import { plural } from "@/lib/job-times";
import {
  getUnroutable,
  reasonCode,
  reasonFix,
  reasonText,
  type UnroutableReason,
  UNROUTABLE_DAYS,
} from "@/lib/unroutable";
import { cn, exact } from "@/lib/utils";

const LINK = "text-go hover:text-go-hover";
const CARD = "grid content-start rounded-lg border border-border/60 bg-card px-4 py-3.5";

function useReport(workspaceId: string) {
  return useQuery({
    queryKey: ["unroutable", workspaceId],
    queryFn: () => getUnroutable(workspaceId),
  }).data;
}

// "Machine paused" from "Self-hosted: machine paused".
function shortText(reason: UnroutableReason) {
  const text = reasonText(reason);
  const tail = text.includes(": ") ? text.slice(text.indexOf(": ") + 2) : text;
  return tail.charAt(0).toUpperCase() + tail.slice(1);
}

function Mark({ reason }: { reason: UnroutableReason }) {
  if (reason.kind === "setup")
    return (
      <span className="grid size-5 place-items-center rounded-[5px] bg-muted text-muted-foreground">
        <ShieldAlertIcon className="size-3" />
      </span>
    );
  if (reason.provider === "machine")
    return (
      <span className="grid size-5 place-items-center rounded-[5px] bg-muted text-muted-foreground">
        <ServerIcon className="size-3" />
      </span>
    );
  return <ProviderMark provider={reason.provider} />;
}

function fixTarget(reason: UnroutableReason) {
  const fix = reasonFix(reason);
  return fix && "to" in fix ? fix : null;
}

const Activity = ({ className }: { className?: string }) => (
  <Link
    to="/activity"
    search={{ type: "job", result: "failed", days: UNROUTABLE_DAYS }}
    className={cn("text-xs", LINK, className)}
  >
    See failed jobs in Activity
  </Link>
);

// O: today's card without bars or the subtitle; fix link + when on one muted line.
function TextRows({ workspaceId }: { workspaceId: string }) {
  const report = useReport(workspaceId);
  if (!report) return null;
  return (
    <section className={cn(CARD, "gap-3")}>
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">Couldn't route</h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {plural(report.failed, "job")}
        </span>
      </div>
      <ul className="grid gap-2.5">
        {report.reasons.slice(0, 4).map((reason) => {
          const fix = reasonFix(reason);
          return (
            <li key={reasonCode(reason)} className="grid gap-0.5">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="min-w-0">{reasonText(reason)}</span>
                <span className="text-muted-foreground tabular-nums">{exact(reason.count)}</span>
              </div>
              <div className="flex gap-2 text-xs text-muted-foreground">
                {fix && "to" in fix ? (
                  <span className={LINK}>{fix.label}</span>
                ) : fix ? (
                  <span>{fix.label}</span>
                ) : null}
                <span>· {timeAgo(reason.latest.at)}</span>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="flex justify-between">
        <Activity />
        <span className="text-xs text-muted-foreground">Show all 5</span>
      </div>
    </section>
  );
}

// One row per reason: runner mark, short reason, count; the row goes where it's fixed.
function IconRow({ reason, dense }: { reason: UnroutableReason; dense?: boolean }) {
  const fix = fixTarget(reason);
  return (
    <li>
      <a
        href={fix ? "#" : undefined}
        title={reasonFix(reason)?.label}
        onClick={(e) => e.preventDefault()}
        className={cn(
          "group -mx-2 flex items-center gap-2.5 rounded-md px-2 hover:bg-muted/60",
          dense ? "py-1 text-xs" : "py-1.5 text-sm",
        )}
      >
        <Mark reason={reason} />
        <span className="min-w-0 flex-1 truncate">{shortText(reason)}</span>
        <span className="text-muted-foreground tabular-nums">{exact(reason.count)}</span>
        <ChevronRightIcon
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100",
            !fix && "invisible",
          )}
        />
      </a>
    </li>
  );
}

// P: icon rows, one line each, no bars.
function IconRows({ workspaceId }: { workspaceId: string }) {
  const report = useReport(workspaceId);
  if (!report) return null;
  return (
    <section className={cn(CARD, "gap-2")}>
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">Couldn't route</h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {plural(report.failed, "job")}
        </span>
      </div>
      <ul className="grid">
        {report.reasons.map((reason) => (
          <IconRow key={reasonCode(reason)} reason={reason} />
        ))}
      </ul>
      <Activity />
    </section>
  );
}

// Q: no card of its own; under the week's chart, keyed to its red.
function Folded({ workspaceId }: { workspaceId: string }) {
  const report = useReport(workspaceId);
  const [all, setAll] = useState(false);
  return (
    <RouteOutcomesCard workspaceId={workspaceId}>
      {report && report.reasons.length > 0 && (
        <div className="mt-1 grid gap-1.5 border-t border-border/60 pt-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-1.5">
              <span className="size-2 rounded-[2px]" style={{ background: "var(--rr-del)" }} />
              <span className="font-medium">{plural(report.failed, "job")} couldn't route</span>
            </span>
            <Activity className="text-muted-foreground hover:text-foreground" />
          </div>
          <ul className="grid">
            {(all ? report.reasons : report.reasons.slice(0, 3)).map((reason) => (
              <IconRow key={reasonCode(reason)} reason={reason} dense />
            ))}
          </ul>
          {report.reasons.length > 3 && (
            <button
              type="button"
              className="justify-self-start text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setAll(!all)}
            >
              {all ? "Show fewer" : `${report.reasons.length - 3} more`}
            </button>
          )}
        </div>
      )}
    </RouteOutcomesCard>
  );
}

// R: one quiet line; opens to the icon rows.
function OneLine({ workspaceId, open: startOpen }: { workspaceId: string; open?: boolean }) {
  const report = useReport(workspaceId);
  const [open, setOpen] = useState(!!startOpen);
  if (!report) return null;
  const top = report.reasons[0]!;
  return (
    <section className="grid rounded-lg border border-border/60 bg-card">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2.5 px-4 py-3 text-left text-sm"
      >
        <span className="size-2 shrink-0 rounded-full" style={{ background: "var(--rr-del)" }} />
        <span className="min-w-0 flex-1">
          <span className="font-medium">{plural(report.failed, "job")} couldn't route</span>
          {!open && (
            <span className="block truncate text-xs text-muted-foreground">
              Mostly {shortText(top).toLowerCase()} ({top.count})
            </span>
          )}
        </span>
        <ChevronDownIcon
          className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-180")}
        />
      </button>
      {open && (
        <div className="grid gap-2 px-4 pb-3.5">
          <ul className="grid">
            {report.reasons.map((reason) => (
              <IconRow key={reasonCode(reason)} reason={reason} />
            ))}
          </ul>
          <Activity />
        </div>
      )}
    </section>
  );
}

export function ProtoRail({
  variant,
  workspaceId,
  setup,
}: {
  variant: string;
  workspaceId: string;
  setup: React.ReactNode;
}) {
  const outcomes = <RouteOutcomesCard workspaceId={workspaceId} />;
  const body =
    variant === "o" ? (
      <>
        {outcomes}
        <TextRows workspaceId={workspaceId} />
      </>
    ) : variant === "p" ? (
      <>
        {outcomes}
        <IconRows workspaceId={workspaceId} />
      </>
    ) : variant === "q" ? (
      <Folded workspaceId={workspaceId} />
    ) : (
      <>
        {outcomes}
        <OneLine workspaceId={workspaceId} open={variant === "r-open"} />
      </>
    );
  return (
    <div className="grid min-w-0 flex-[1_1_300px] content-start gap-3">
      {body}
      {setup}
    </div>
  );
}
