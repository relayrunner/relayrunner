// PROTOTYPE, not for merging: slimmer headers (?v=g|h|i) over the Providers page's own table.
import { type ReactNode, useMemo } from "react";
import { ShareBar } from "@/components/share-bar";
import { StackedBars, Swatch } from "@/components/stacked-bars";
import { useHistoryDrill } from "@/lib/history-link";
import { providerColors } from "@/lib/provider-colors";
import { providerInfo } from "@/lib/provider-catalog";
import type { ProvidersOverview } from "@/lib/providers";
import { startOfDay } from "@/lib/time-zone";
import { minutes } from "@/lib/usage";
import { cn } from "@/lib/utils";

export const VERSIONS = ["g", "h", "i", "today"] as const;
export type ProtoVersion = (typeof VERSIONS)[number];

function useUsage(overview: ProvidersOverview) {
  return useMemo(() => {
    const used = overview.providers
      .filter((p) => p.billedMinutes > 0)
      .toSorted((a, b) => b.billedMinutes - a.billedMinutes);
    const colors = providerColors(used.map((p) => p.provider));
    const total = used.reduce((n, p) => n + p.billedMinutes, 0);
    return {
      total,
      series: used.map((p) => ({
        key: p.provider,
        label: providerInfo(p.provider).name,
        color: colors.get(p.provider)!,
        minutes: p.billedMinutes,
      })),
    };
  }, [overview]);
}

type Used = ReturnType<typeof useUsage>;

const percent = (part: number, total: number) => {
  const value = (part / total) * 100;
  return value < 1 ? "<1%" : `${Math.round(value)}%`;
};

function Total({ total, picker }: { total: number; picker: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <span className="flex items-baseline gap-2">
        <span className="text-xl font-semibold tabular-nums">{minutes(total)}</span>
        <span className="text-sm text-muted-foreground">billed minutes</span>
      </span>
      {picker}
    </div>
  );
}

function Split({ series, total }: Used) {
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
      {series.map((s) => (
        <li key={s.key} className="inline-flex items-center gap-1.5">
          <Swatch color={s.color} />
          {s.label}
          <span className="text-foreground tabular-nums">{percent(s.minutes, total)}</span>
        </li>
      ))}
    </ul>
  );
}

/** G: the total and one thin bar of how it splits. */
export function UsageShare({
  overview,
  picker,
}: {
  overview: ProvidersOverview;
  picker: ReactNode;
}) {
  const used = useUsage(overview);
  return (
    <div className="grid gap-3">
      <Total total={used.total} picker={picker} />
      {used.total > 0 && (
        <>
          <ShareBar
            label="Billed minutes by provider"
            parts={used.series.map((s) => ({
              key: s.key,
              value: s.minutes,
              fill: s.color,
              tip: `${s.label}: ${minutes(s.minutes)} min`,
            }))}
          />
          <Split {...used} />
        </>
      )}
    </div>
  );
}

/** H: the total, with the chart cut down to a strip a few lines tall. */
export function UsageTrend({
  overview,
  from,
  picker,
}: {
  overview: ProvidersOverview;
  from: number;
  picker: ReactNode;
}) {
  const used = useUsage(overview);
  const select = useHistoryDrill(overview.bucketMs);
  return (
    <div className="grid gap-3">
      <Total total={used.total} picker={picker} />
      {used.total > 0 && (
        <>
          {overview.buckets.length > 1 && (
            <StackedBars
              buckets={overview.buckets.map((b) => ({
                start: Math.max(b.start, startOfDay(from)),
                values: b.minutes,
              }))}
              bucketMs={overview.bucketMs}
              series={used.series}
              format={(value) => `${minutes(value)} min`}
              label="Billed minutes by provider"
              totalText={(total) => `${minutes(total)} min`}
              select={select}
              height={64}
              areas
              bare
            />
          )}
          <Split {...used} />
        </>
      )}
    </div>
  );
}

/** The headers and today's page, to flip between. */
export function Switcher({ v, onPick }: { v: ProtoVersion; onPick: (v: ProtoVersion) => void }) {
  return (
    <div
      data-switcher
      className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 gap-1 rounded-full border bg-popover p-1 text-sm shadow-lg"
    >
      {VERSIONS.map((id) => (
        <button
          key={id}
          type="button"
          aria-pressed={v === id}
          onClick={() => onPick(id)}
          className={cn(
            "rounded-full px-3 py-1",
            v === id ? "bg-foreground text-background" : "text-muted-foreground",
          )}
        >
          {id === "today" ? "Today" : id.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
