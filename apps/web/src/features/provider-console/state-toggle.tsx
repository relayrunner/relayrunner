import { Link } from "@tanstack/react-router";
import { cn } from "@/lib/utils";

/** `?state=new` shows a console page before the provider has set it up. */
export type PageState = "new" | "ready";

export const validateState = (search: Record<string, unknown>): { state?: "new" } =>
  search.state === "new" ? { state: "new" } : {};

// PROTOTYPE: flips a console page between its first-time and set-up states, for design review.
export function StateToggle({ state }: { state: PageState }) {
  const option = (value: PageState, label: string) => (
    <Link
      to="."
      search={value === "new" ? { state: "new" } : {}}
      replace
      className={cn(
        "rounded-[5px] px-2.5 py-1 transition-colors",
        state === value
          ? "bg-background text-foreground shadow-sm"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </Link>
  );
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="text-muted-foreground">Prototype</span>
      <div className="flex rounded-md border border-dashed bg-muted p-0.5">
        {option("new", "Not set up")}
        {option("ready", "Set up")}
      </div>
    </div>
  );
}
