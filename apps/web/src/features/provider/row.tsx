import type { ReactNode } from "react";

/** One setting on a provider's Connection tab: its name and what it's for, then its controls. */
export function Row({
  title,
  detail,
  children,
}: {
  title: string;
  detail: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid gap-4 border-b py-6 first:pt-2 last:border-b-0 md:grid-cols-[14rem_1fr]">
      <div className="grid content-start gap-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        <p className="text-xs text-muted-foreground">{detail}</p>
      </div>
      <div className="grid min-w-0 content-start gap-3">{children}</div>
    </section>
  );
}
