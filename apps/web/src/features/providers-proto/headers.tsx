// PROTOTYPE, not for merging: slimmer headers (?v=h|h1|h2|h3) over the Providers page's own table.
import { type ReactNode, useMemo } from "react";
import { ShareChart } from "@/components/chart-card";
import { countScale } from "@/components/chart-parts";
import { StackedBars, Swatch } from "@/components/stacked-bars";
import { useHistoryDrill } from "@/lib/history-link";
import { providerColors } from "@/lib/provider-colors";
import { providerInfo } from "@/lib/provider-catalog";
import type { ProvidersOverview } from "@/lib/providers";
import { CHART_CARD, SHARE_HIDE } from "@/lib/chart-share";
import { shortDate, startOfDay } from "@/lib/time-zone";
import { minutes } from "@/lib/usage";
import { cn, count } from "@/lib/utils";

export const VERSIONS = ["h1", "h2", "h3", "h", "today"] as const;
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

type Axis = "none" | "ticks" | "top" | "peak";
const AXIS: Record<Exclude<ProtoVersion, "today">, Axis> = {
  h: "none",
  h1: "ticks",
  h2: "top",
  h3: "peak",
};
const LABEL = "pointer-events-none absolute text-[10px] leading-none text-muted-foreground";
// StackedBars' own top margin when it's bare.
const TOP = 2;

/** The strip chart, with as much of a Y axis as `axis` asks for. */
function Strip({
  overview,
  from,
  used,
  axis,
}: {
  overview: ProvidersOverview;
  from: number;
  used: Used;
  axis: Axis;
}) {
  const select = useHistoryDrill(overview.bucketMs);
  const height = axis === "ticks" ? 80 : 64;
  const totals = overview.buckets.map((b) =>
    used.series.reduce((n, s) => n + (b.minutes[s.key] ?? 0), 0),
  );
  const max = Math.max(...totals);
  const { y, ticks } = countScale(max, TOP, height);
  const peak = totals.indexOf(max);
  const peakAt = (peak / (totals.length - 1)) * 100;
  const lines = axis === "ticks" ? ticks : axis === "top" ? ticks.slice(-1) : [];
  return (
    <div className={cn(axis === "ticks" && "pl-9", (axis === "top" || axis === "peak") && "pt-4")}>
      <div className="relative">
        {lines.map((tick) => (
          <div
            key={tick}
            aria-hidden
            className="pointer-events-none absolute inset-x-0 border-t"
            style={{ top: y(tick) }}
          >
            <span
              className={cn(
                LABEL,
                axis === "ticks" ? "right-full mr-2 -translate-y-1/2" : "bottom-full left-0 mb-1",
              )}
            >
              {count(tick)}
              {axis === "top" && " min"}
            </span>
          </div>
        ))}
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
          height={height}
          areas
          bare
        />
        {axis === "peak" && (
          <>
            <span
              aria-hidden
              className="pointer-events-none absolute size-1.5 -translate-1/2 rounded-full bg-foreground"
              style={{ left: `${peakAt}%`, top: y(max) }}
            />
            <span
              className={cn(LABEL, "-translate-y-full whitespace-nowrap")}
              style={{
                top: y(max) - 7,
                // Kept inside the chart near either end.
                ...(peakAt > 85
                  ? { right: 0 }
                  : peakAt < 15
                    ? { left: 0 }
                    : { left: `${peakAt}%`, translate: "-50% -100%" }),
              }}
            >
              <span className="text-foreground">{minutes(max)} min</span>{" "}
              {shortDate(overview.buckets[peak]!.start)}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/** The total, the chart cut down to a strip, and each provider's share. */
export function UsageTrend({
  v,
  overview,
  from,
  picker,
}: {
  v: Exclude<ProtoVersion, "today">;
  overview: ProvidersOverview;
  from: number;
  picker: ReactNode;
}) {
  const used = useUsage(overview);
  const share = v !== "h" && used.total > 0 && <ShareChart name="billed-minutes-by-provider" />;
  const last = overview.buckets.at(-1);
  return (
    <section {...CHART_CARD} className="grid gap-3">
      <Total
        total={used.total}
        picker={
          <div className="flex items-center gap-2">
            <div {...SHARE_HIDE}>{picker}</div>
            {v !== "h3" && share}
          </div>
        }
      />
      {used.total > 0 && (
        <>
          {overview.buckets.length > 1 && (
            <Strip overview={overview} from={from} used={used} axis={AXIS[v]} />
          )}
          <div className="flex items-center justify-between gap-4">
            <Split {...used} />
            <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
              {v !== "h" && last && (
                <span className="tabular-nums">
                  {shortDate(from)} – {shortDate(last.start)}
                </span>
              )}
              {v === "h3" && share}
            </div>
          </div>
        </>
      )}
    </section>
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
