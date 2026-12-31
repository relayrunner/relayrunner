// The Providers page's header: the range's minutes, a chart a few lines tall of how they split by
// provider, and each provider's share. They're rounded as each provider bills them, but aren't
// called billed: a plan's included minutes and GitHub's free ones for public repos count too.
import { type ReactNode, useMemo } from "react";
import { ShareChart } from "@/components/chart-card";
import { ProviderMark } from "@/components/providers";
import { BARE_TOP, StackedBars, Swatch } from "@/components/stacked-bars";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { CHART_CARD, SHARE_HIDE } from "@/lib/chart-share";
import { useHistoryDrill } from "@/lib/history-link";
import { providerInfo } from "@/lib/provider-catalog";
import { providerColors } from "@/lib/provider-colors";
import type { ProvidersOverview } from "@/lib/providers";
import { shortDate, startOfDay } from "@/lib/time-zone";
import { minutes } from "@/lib/usage";

const HEIGHT = 96;
// The providers named under the chart: the biggest few that ran at least this share of the
// minutes. The rest count as one, so a workspace that tries many keeps its names on one line.
const NAMED = 4;
const MIN_SHARE = 0.01;
const REST = "rest";

type Used = { key: string; label: string; color: string; minutes: number };

function share(part: number, total: number) {
  const percent = (part / total) * 100;
  return percent < 1 ? "<1%" : `${Math.round(percent)}%`;
}

/** The providers to name, biggest first, and the ones to count together. */
function split(used: Used[], total: number): { named: Used[]; rest: Used[] } {
  // A single one left over takes no more room by name.
  if (used.length <= NAMED + 1) return { named: used, rest: [] };
  const big = used.filter((p) => p.minutes / total >= MIN_SHARE).length;
  const named = Math.min(Math.max(big, 1), NAMED);
  return { named: used.slice(0, named), rest: used.slice(named) };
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
  const used = useMemo((): Used[] => {
    const ran = overview.providers
      .filter((p) => p.billedMinutes > 0)
      .toSorted((a, b) => b.billedMinutes - a.billedMinutes);
    const colors = providerColors(ran.map((p) => p.provider));
    return ran.map((p) => ({
      key: p.provider,
      label: providerInfo(p.provider).name,
      color: colors.get(p.provider)!,
      minutes: p.billedMinutes,
    }));
  }, [overview]);
  const total = used.reduce((sum, p) => sum + p.minutes, 0);
  const { named, rest } = split(used, total);
  const last = overview.buckets.at(-1);
  return (
    <section {...CHART_CARD} aria-label="Minutes by provider" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-3">
        <h2 className="flex items-baseline gap-2">
          <span className="text-xl font-semibold tabular-nums">{minutes(total)}</span>
          <span className="text-sm text-muted-foreground">minutes</span>
        </h2>
        <div {...SHARE_HIDE} className="flex items-center gap-1">
          {picker}
          {/* Under the chart on a wider screen; a phone has no room for them there. */}
          {total > 0 && (
            <div className="-mr-1.5 sm:hidden">
              <ShareChart name="minutes-by-provider" />
            </div>
          )}
        </div>
      </div>
      {total > 0 && last && (
        <>
          {/* One point says nothing the total doesn't. */}
          {overview.buckets.length > 1 && (
            <MinutesStrip overview={overview} from={from} named={named} rest={rest} />
          )}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground">
            {/* `contents` lets the dates share the names' last line when they wrap. */}
            <ul className="contents">
              {named.map((s) => (
                <li key={s.key} className="inline-flex items-center gap-1.5">
                  <Swatch color={s.color} />
                  {s.label}
                  <span className="text-foreground tabular-nums">{share(s.minutes, total)}</span>
                </li>
              ))}
              {rest.length > 0 && (
                <li className="flex">
                  <Rest rest={rest} total={total} />
                </li>
              )}
            </ul>
            <div className="ml-auto flex items-center gap-2">
              {/* The image leaves the picker out, so this says what it covers. */}
              <span className="tabular-nums">
                {shortDate(from)} – {shortDate(last.start)}
              </span>
              <div className="max-sm:hidden">
                <ShareChart name="minutes-by-provider" />
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

const restMinutes = (rest: Used[]) => rest.reduce((sum, p) => sum + p.minutes, 0);

/** The providers too small to name, listed when it's opened. */
function Rest({ rest, total }: { rest: Used[]; total: number }) {
  return (
    <Popover>
      <PopoverTrigger className="inline-flex items-center gap-1.5 rounded-sm hover:text-foreground">
        <Swatch color={REST_COLOR} />
        {rest.length} more
        <span className="text-foreground tabular-nums">{share(restMinutes(rest), total)}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-3">
        <ul className="grid max-h-96 gap-1.5 overflow-y-auto text-xs">
          {rest.map((p) => (
            <li key={p.key} className="flex items-center justify-between gap-4">
              <span className="flex min-w-0 items-center gap-2">
                <ProviderMark provider={p.key} />
                <span className="truncate">{p.label}</span>
              </span>
              <span className="text-muted-foreground tabular-nums">{minutes(p.minutes)} min</span>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

const REST_COLOR = "var(--job-none)";

/** The chart, under a line at its busiest point that gives its scale. */
function MinutesStrip({
  overview,
  from,
  named,
  rest,
}: {
  overview: ProvidersOverview;
  from: number;
  named: Used[];
  rest: Used[];
}) {
  const select = useHistoryDrill(overview.bucketMs);
  const buckets = overview.buckets.map((b) => ({
    start: Math.max(b.start, startOfDay(from)),
    values: {
      ...b.minutes,
      [REST]: rest.reduce((sum, p) => sum + (b.minutes[p.key] ?? 0), 0),
    } as Record<string, number>,
  }));
  const series = rest.length
    ? [...named, { key: REST, label: `${rest.length} more`, color: REST_COLOR }]
    : named;
  const max = Math.max(
    ...buckets.map((b) => series.reduce((sum, s) => sum + (b.values[s.key] ?? 0), 0)),
  );
  return (
    <div className="relative mt-4">
      <div
        className="pointer-events-none absolute inset-x-0 border-t text-[10px] leading-none text-muted-foreground"
        style={{ top: BARE_TOP }}
      >
        <span className="absolute bottom-full left-0 mb-1">{minutes(max)} min</span>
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
        segmentGap={1}
        bare
      />
    </div>
  );
}
