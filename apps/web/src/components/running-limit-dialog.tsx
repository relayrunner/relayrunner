import {
  MAX_RUNNING,
  maxRunningOf,
  RUNNER_LABELS,
  type RunnerStep,
  type RunningMax,
  runningText,
  type RunningUnit,
} from "@relayrunner/runner-order";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { withMaxRunning } from "@/lib/spend-caps";

/** Sets how many vCPUs or jobs a hosted step runs at once before new jobs go to the next step. */
export function RunningLimitDialog({
  step,
  plan,
  onChange,
  onClose,
}: {
  step: RunnerStep;
  /** The account's own limit there, filled in until the step has one. Null when it isn't known. */
  plan: RunningMax | null;
  onChange: (step: RunnerStep) => void;
  onClose: () => void;
}) {
  const current = maxRunningOf(step);
  const start = current ?? plan;
  const [text, setText] = useState(start ? String(start.limit) : "");
  const [unit, setUnit] = useState<RunningUnit>(start?.unit ?? "vcpus");
  const limit = Number(text);
  const valid = Number.isInteger(limit) && limit >= 1 && limit <= MAX_RUNNING;
  const save = (max: RunningMax | undefined) => {
    onChange(withMaxRunning(step, max));
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) save({ limit, unit });
          }}
        >
          <DialogHeader>
            <DialogTitle>Limit running jobs on {RUNNER_LABELS[step.key]}</DialogTitle>
            <DialogDescription>
              {plan
                ? `Your ${RUNNER_LABELS[step.key]} plan runs ${runningText(plan.limit, plan.unit)} at once. `
                : `Enter the most your ${RUNNER_LABELS[step.key]} plan runs at once, from its pricing or limits page. `}
              When a new job wouldn't fit, it goes to the next step.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_RUNNING}
              step={1}
              value={text}
              placeholder="32"
              aria-label="Most at once"
              aria-invalid={text !== "" && !valid}
              onChange={(event) => setText(event.target.value)}
              className="w-28 tabular-nums"
            />
            <Select value={unit} onValueChange={(next) => setUnit(next as RunningUnit)}>
              <SelectTrigger aria-label="Counted in" className="w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="vcpus">vCPU</SelectItem>
                <SelectItem value="jobs">jobs</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            {current && (
              <Button type="button" variant="outline" onClick={() => save(undefined)}>
                Remove limit
              </Button>
            )}
            <Button type="submit" disabled={!valid}>
              Set limit
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
