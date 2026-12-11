// Sets one job's type on Performance › Job types: a built-in type, a custom type already in use,
// or a new name. A type the repo's relayrunner.yml sets can only change in that file.
import { CheckIcon, FileCodeIcon, PencilIcon } from "lucide-react";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Swatch } from "@/components/stacked-bars";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { JOB_TYPES, MAX_JOB_TYPE_LENGTH } from "@relayrunner/api-types";
import { errorText } from "@/lib/api";
import { type JobTypeTime, typeColor, typeLabel } from "@/lib/job-types";
import { cn } from "@/lib/utils";

export function JobTypePicker({
  job,
  custom,
  onPick,
}: {
  job: JobTypeTime;
  /** Custom types in use in the workspace, to pick again. */
  custom: string[];
  onPick: (type: string | null) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (job.typeBy === "repo")
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex size-6 items-center justify-center text-muted-foreground">
            <FileCodeIcon aria-label="Set in relayrunner.yml" className="size-3.5" />
          </span>
        </TooltipTrigger>
        <TooltipContent>Set in relayrunner.yml</TooltipContent>
      </Tooltip>
    );

  const pick = async (type: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await onPick(type);
      setOpen(false);
      setName("");
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  const option = (type: string) => (
    <button
      key={type}
      type="button"
      disabled={busy}
      onClick={() => void pick(type)}
      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted"
    >
      <Swatch color={typeColor(type)} />
      <span className="flex-1 truncate">{typeLabel(type)}</span>
      {job.type === type && <CheckIcon aria-hidden className="size-3.5" />}
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Set the type of ${job.job}`}
          className={cn(
            "inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground",
            job.typeBy !== "dashboard" &&
              "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
          )}
        >
          <PencilIcon className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 p-1">
        {JOB_TYPES.map(option)}
        {custom.map(option)}
        <form
          className="border-t p-1 pt-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) void pick(name.trim());
          }}
        >
          <Input
            value={name}
            maxLength={MAX_JOB_TYPE_LENGTH}
            onChange={(event) => setName(event.target.value)}
            placeholder="New type, such as plan"
            aria-label="New type"
            className="h-8"
          />
        </form>
        {job.typeBy === "dashboard" && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void pick(null)}
            className="w-full rounded-sm px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-muted"
          >
            Go back to the name or AI
          </button>
        )}
        {error && <p className="px-2 py-1 text-xs text-destructive">{error}</p>}
      </PopoverContent>
    </Popover>
  );
}
