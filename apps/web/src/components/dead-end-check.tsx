// The Router page's dead-end check, at the end of the order under "When no step can take a job":
// one line saying how many recent jobs no step could ever take (lib/dead-ends.ts). Review opens
// them grouped by reason, each group with a fix when one change to the order would do, and each
// job with "Leave it" for the ones someone means to keep as they are.
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { autoJobName } from "@/lib/auto-jobs";
import {
  DEAD_END_DAYS,
  type DeadEnd,
  type DeadEndCheck as Check,
  type DeadEndGroup,
  deadEndShape,
  deadEndText,
  groupDeadEnds,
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
  const [expanded, setExpanded] = useState(false);
  const { open, left } = check;
  const groups = useMemo(() => groupDeadEnds(open), [open]);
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
      <div className="flex min-h-8 items-stretch gap-2.5 pl-5">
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
        <div className="grid gap-3 rounded-lg border border-dashed border-run px-4 py-2.5 text-sm">
          <div className="flex items-center gap-2.5">
            <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-run" />
            <p className="min-w-0 flex-1">
              <span className="font-medium">
                {plural(open.length, "job")} {open.length === 1 ? "has" : "have"} nowhere to run
              </span>{" "}
              <span className="text-muted-foreground">· {fixCount(groups)}</span>
            </p>
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? "Hide" : "Review"}
              {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
            </Button>
          </div>
          {expanded && (
            <>
              <p className="text-xs text-muted-foreground">
                No step in this order can always take {open.length === 1 ? "it" : "them"}, so{" "}
                {open.length === 1 ? "it fails" : "they fail"} with "no eligible runner". Going by
                the last {DEAD_END_DAYS} days of runs.
              </p>
              <ul className="grid divide-y">
                {groups.map((group) => (
                  <DeadEndGroupRow
                    key={group.id}
                    group={group}
                    editable={editable}
                    onFix={onFix}
                    onLeave={onLeave}
                  />
                ))}
              </ul>
              {leftToggle}
              {showLeft && (
                <DeadEndList items={left} editable={false} onFix={onFix} onLeave={onLeave} />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// One reason jobs are stuck: its fix, and the jobs behind an arrow with "Leave it" for each.
function DeadEndGroupRow({
  group,
  editable,
  onFix,
  onLeave,
}: {
  group: DeadEndGroup;
  editable: boolean;
  onFix: (fix: DeadEndFix) => void;
  onLeave: (deadEnd: DeadEnd, left: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <li className="grid gap-2 py-2.5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button
          type="button"
          aria-expanded={open}
          className="flex min-w-0 flex-1 basis-64 items-start gap-1.5 text-left"
          onClick={() => setOpen(!open)}
        >
          <Chevron aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <span className="grid min-w-0 gap-0.5">
            <span className="text-[13px]">
              <span className="font-medium">{group.title}.</span>{" "}
              <span className="text-muted-foreground">{group.why}</span>
            </span>
            {!open && (
              <span className="truncate text-xs text-muted-foreground">
                {group.items.map((item) => autoJobName(item.job)).join(", ")}
              </span>
            )}
          </span>
        </button>
        {editable && group.fix && (
          <Button size="sm" variant="outline" onClick={() => onFix(group.fix!)}>
            {fixLabel(group.fix.kind, group.fix.key)}
          </Button>
        )}
      </div>
      {open && (
        <div className="pl-5">
          <DeadEndList items={group.items} editable={false} onFix={onFix} onLeave={onLeave} />
        </div>
      )}
    </li>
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

function fixCount(groups: DeadEndGroup[]) {
  const n = groups.filter((group) => group.fix).length;
  return n === 0 ? "no quick fix" : `${n} quick ${n === 1 ? "fix" : "fixes"}`;
}
