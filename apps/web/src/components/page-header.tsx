import type { ReactNode } from "react";
import { usePageTitle } from "@/lib/page-title";
import { cn } from "@/lib/utils";

export function PageHeader({
  title,
  action,
  className,
  children,
}: {
  title: string;
  /** Rendered at the end of the title row, e.g. the page's primary button. */
  action?: ReactNode;
  /** A narrower page's max width (settings pages use `max-w-3xl`), so the action lines up with the content's
   * edge. Report pages fill the window and leave it out. The subtitle stays at a readable width either way. */
  className?: string;
  children?: ReactNode;
}) {
  usePageTitle(title);
  return (
    <header className={cn("mb-8", className)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[21px] leading-tight font-bold tracking-[-0.01em]">{title}</h1>
        {/* Pulled in so a button taller than the title doesn't push it down, keeping every
            page's title and subtitle at the same height. */}
        {action && <div className="-my-1.5">{action}</div>}
      </div>
      {children && <p className="mt-2 max-w-3xl text-muted-foreground">{children}</p>}
    </header>
  );
}
