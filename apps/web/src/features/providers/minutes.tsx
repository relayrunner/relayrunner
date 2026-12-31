// The Providers page's header: the range's minutes, a chart a few lines tall of how they split by
// provider, and each provider's share. They're rounded as each provider bills them, but aren't
// called billed: a plan's included minutes and GitHub's free ones for public repos count too.
import { type ReactNode, useMemo } from "react";
import { ShareChart } from "@/components/chart-card";
import { countScale } from "@/components/chart-parts";
import { BARE_TOP, StackedBars, Swatch } from "@/components/stacked-bars";
import { CHART_CARD, SHARE_HIDE } from "@/lib/chart-share";
import { useHistoryDrill } from "@/lib/history-link";
import { providerInfo } from "@/lib/provider-catalog";
import { providerColors } from "@/lib/provider-colors";
import type { ProvidersOverview } from "@/lib/providers";
import { shortDate, startOfDay } from "@/lib/time-zone";
import { minutes } from "@/lib/usage";
import { count } from "@/lib/utils";

const HEIGHT = 64;

function share(part: number, total: number) {
  const percent = (part / total) * 100;
  return percent < 1 ? "<1%" : `${Math.round(percent)}%`;
}

export function ProviderMinutes({
  overview,
  from,
  picker,
}: {
  overview: ProvidersOverview;
  /** The range's start: a first point that began before it is only counted from there. */
  from: number;
  picker: ReactNode;
}) {
  // Biggest first, so the biggest is at the bottom of the chart.
  const series = useMemo(() => {
    const used = overview.providers
      .filter((p) => p.billedMinutes > 0)
      .toSorted((a, b) => b.billedMinutes - a.billedMinutes);
    const colors = providerColors(used.map((p) => p.provider));
    return used.map((p) => ({
      key: p.provider,
      label: providerInfo(p.provider).name,
      color: colors.get(p.provider)!,
      minutes: p.billedMinutes,
    }));
  }, [overview]);
  const total = series.reduce((sum, s) => sum + s.minutes, 0);
  const last = overview.buckets.at(-1);
  return (
    <section {...CHART_CARD} aria-label="Minutes by provider" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-baseline gap-2">
          <span className="text-xl font-semibold tabular-nums">{minutes(total)}</span>
          <span className="text-sm text-muted-foreground">minutes</span>
        </h2>
        <div {...SHARE_HIDE}>{picker}</div>
      </div>
      {total > 0 && last && (
        <>
          {/* One point says nothing the total doesn't. */}
          {overview.buckets.length > 1 && (
            <MinutesStrip overview={overview} from={from} series={series} />
          )}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <ul className="flex flex-wrap gap-x-5 gap-y-1">
              {series.map((s) => (
                <li key={s.key} className="inline-flex items-center gap-1.5">
                  <Swatch color={s.color} />
                  {s.label}
                  <span className="text-foreground tabular-nums">{share(s.minutes, total)}</span>
                </li>
              ))}
            </ul>
            <div className="ml-auto flex items-center gap-2">
              {/* The image leaves the picker out, so this says what it covers. */}
              <span className="tabular-nums">
                {shortDate(from)} – {shortDate(last.start)}
              </span>
              <ShareChart name="minutes-by-provider" />
            </div>
          </div>
        </>
      )}
    </section>
  );
}

/** The chart, under one line that gives its scale. */
function MinutesStrip({
  overview,
  from,
  series,
}: {
  overview: ProvidersOverview;
  from: number;
  series: { key: string; label: string; color: string }[];
}) {
  const select = useHistoryDrill(overview.bucketMs);
  const buckets = overview.buckets.map((b) => ({
    start: Math.max(b.start, startOfDay(from)),
    values: b.minutes,
  }));
  const max = Math.max(
    ...buckets.map((b) => series.reduce((sum, s) => sum + (b.values[s.key] ?? 0), 0)),
  );
  const { y, ticks } = countScale(max, BARE_TOP, HEIGHT);
  const top = ticks.at(-1)!;
  return (
    <div className="relative mt-4">
      <div
        className="pointer-events-none absolute inset-x-0 border-t text-[10px] leading-none text-muted-foreground"
        style={{ top: y(top) }}
      >
        <span className="absolute bottom-full left-0 mb-1">{count(top)} min</span>
      </div>
      <StackedBars
        buckets={buckets}
        bucketMs={overview.bucketMs}
        series={series}
        format={(value) => `${minutes(value)} min`}
        label="Minutes by provider"
        totalText={(sum) => `${minutes(sum)} min`}
        select={select}
        height={HEIGHT}
        areas
        bare
      />
    </div>
  );
}
