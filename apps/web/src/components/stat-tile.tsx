import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";

/** A headline number on a card, with what it counts and up to two lines under it. */
export function StatTile({
  label,
  value,
  detail,
  note,
  noteTitle,
}: {
  label: string;
  value: ReactNode;
  detail?: string;
  /** A second line under `detail`, such as the change from the range before. */
  note?: string;
  /** What `note` means, on hover. */
  noteTitle?: string;
}) {
  return (
    <Card className="gap-0 px-4 py-3">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-bold tabular-nums">{value}</div>
      {detail && <div className="mt-0.5 text-sm text-muted-foreground">{detail}</div>}
      {note && (
        <div className="text-sm text-muted-foreground" title={noteTitle}>
          {note}
        </div>
      )}
    </Card>
  );
}
