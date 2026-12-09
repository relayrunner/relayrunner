// The Router page's dead-end check, at the end of the order under "When no step can take a job":
// the recent jobs no step could ever take (lib/dead-ends.ts), each with a fix when one change to
// the order would do and "Leave it" for the ones someone means to keep as they are.
import { CircleCheckIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { autoJobName } from "@/lib/auto-jobs";
import {
  DEAD_END_DAYS,
  type DeadEnd,
  type DeadEndCheck as Check,
  deadEndShape,
  deadEndText,
} from "@/lib/dead-ends";
import { plural } from "@/lib/job-times";
import { cn } from "@/lib/utils";
import { RUNNER_LABELS, type RunnerKey } from "@relayrunner/runner-order";

export type DeadEndFix = NonNullable<DeadEnd["fix"]>;

export function DeadEndCheck({
  check,
  editable,
  onFix,
  onLeave,
}: {
  check: Check;
  /** Whether the reader can change the order, so the fixes show. */
  editable: boolean;
  onFix: (fix: DeadEndFix) => void;
  /** "Leave it", or false to put a job back on the list. */
  onLeave: (deadEnd: DeadEnd, left: boolean) => void;
}) {
  const [showLeft, setShowLeft] = useState(false);
  const { open, left } = check;
  if (check.checked === 0) return null;
  const leftToggle = left.length > 0 && (
    <button
      type="button"
      className="text-xs text-muted-foreground underline-offset-2 hover:underline"
      onClick={() => setShowLeft(!showLeft)}
    >
      {showLeft ? "Hide" : "Show"} {plural(left.length, "job")} you left as is
    </button>
  );

  return (
    <div className="grid">
      <div className="flex min-h-7 items-stretch gap-2.5 pl-[19px]">
        <span aria-hidden className="w-px shrink-0 bg-border" />
        <span className="flex items-center py-1 text-xs text-muted-foreground">
          When no step can take a job
        </span>
      </div>
      {open.length === 0 ? (
        <div className="grid gap-2 rounded-lg border border-dashed px-4 py-3 text-sm">
          <div className="flex items-center gap-3">
            <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-go" />
            <p className="min-w-0 flex-1">
              <span className="font-medium">Every job has somewhere to run.</span>{" "}
              <span className="text-muted-foreground">
                {left.length > 0
                  ? `Apart from the ones you left as is, every job from the last ${DEAD_END_DAYS} days fits a step besides Self-hosted.`
                  : `All ${plural(check.checked, "job")} from the last ${DEAD_END_DAYS} days fit a step besides Self-hosted.`}
              </span>
            </p>
          </div>
          {leftToggle}
          {showLeft && (
            <DeadEndList items={left} editable={false} onFix={onFix} onLeave={onLeave} />
          )}
        </div>
      ) : (
        <div className="grid gap-3 rounded-lg border border-dashed border-run px-4 py-3.5 text-sm">
          <div className="flex items-start gap-3">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-run" />
            <p className="min-w-0 flex-1">
              <span className="font-medium">
                {plural(open.length, "job")} {open.length === 1 ? "has" : "have"} nowhere to run.
              </span>{" "}
              <span className="text-muted-foreground">
                No step in this order can always take {open.length === 1 ? "it" : "them"}, so{" "}
                {open.length === 1 ? "it fails" : "they fail"} with "no eligible runner". Going by
                the last {DEAD_END_DAYS} days of runs.
              </span>
            </p>
          </div>
          <DeadEndList items={open} editable={editable} onFix={onFix} onLeave={onLeave} />
          {leftToggle}
          {showLeft && (
            <DeadEndList items={left} editable={false} onFix={onFix} onLeave={onLeave} />
          )}
        </div>
      )}
    </div>
  );
}

function DeadEndList({
  items,
  editable,
  onFix,
  onLeave,
}: {
  items: DeadEnd[];
  editable: boolean;
  onFix: (fix: DeadEndFix) => void;
  onLeave: (deadEnd: DeadEnd, left: boolean) => void;
}) {
  return (
    <ul className="grid divide-y rounded-md border">
      {items.map((item) => {
        const { job, fix } = item;
        return (
          <li
            key={job.id}
            className={cn(
              "flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5",
              job.deadEndLeft && "opacity-70",
            )}
          >
            <div className="grid min-w-0 flex-1 basis-64 gap-0.5">
              <span className="text-[13px] font-medium">
                {autoJobName(job)}{" "}
                <span className="font-normal text-muted-foreground">
                  {job.repository} · {job.workflow ?? job.workflowPath} · {deadEndShape(item)}
                </span>
              </span>
              <span className="text-xs text-muted-foreground">{deadEndText(item)}</span>
            </div>
            <div className="flex gap-2">
              {editable && fix && (
                <Button size="sm" variant="outline" onClick={() => onFix(fix)}>
                  {fixLabel(fix.kind, fix.key)}
                </Button>
              )}
              {job.canEdit && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground"
                  onClick={() => onLeave(item, !job.deadEndLeft)}
                >
                  {job.deadEndLeft ? "Put back" : "Leave it"}
                </Button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

const fixLabel = (kind: DeadEndFix["kind"], key: RunnerKey) =>
  kind === "add" ? `Add ${RUNNER_LABELS[key]}` : `Turn on ${RUNNER_LABELS[key]}`;
