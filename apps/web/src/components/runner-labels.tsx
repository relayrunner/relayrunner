import { cn } from "@/lib/utils";

/**
 * A job's or runner's runs-on labels as quiet tags, one per label, so "self-hosted, m1, macmini"
 * reads as three labels and not one name. Labels are things you type, so monospace.
 */
export function RunnerLabels({ labels, className }: { labels: string[]; className?: string }) {
  return (
    <span className={cn("inline-flex max-w-full flex-wrap gap-1 align-middle", className)}>
      {labels.map((label) => (
        <span
          key={label}
          className="min-w-0 rounded border border-border/60 bg-secondary px-1.5 font-mono text-xs leading-5 break-all text-secondary-foreground"
        >
          {label}
        </span>
      ))}
    </span>
  );
}
