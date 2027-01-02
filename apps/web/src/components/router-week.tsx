// The Router page's rail: a week of the jobs the order on show routed, by the runner that ran them,
// what each runner's cost, and why some couldn't run.
import type { RouterWeek, RouterWeekProvider, UnroutableReason } from "@relayrunner/api-types";
import { RUNNER_LABELS } from "@relayrunner/runner-order";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { ChartTip, TipHead, TipRow, useWidth } from "@/components/chart-parts";
import { ProviderMark, providerStyle } from "@/components/providers";
import { RAIL_ASIDE, RAIL_HEADING } from "@/components/rail-text";
import { Swatch } from "@/components/stacked-bars";
import { timeAgo } from "@/lib/activity";
import { DAY_MS, plural } from "@/lib/job-times";
import { providerColors } from "@/lib/provider-colors";
import { routerWeekQuery, WEEK_DAYS } from "@/lib/router-week";
import { zoneFormat } from "@/lib/time-zone";
import { reasonAlone, reasonCode, reasonFix } from "@/lib/unroutable";
import { cn, exact } from "@/lib/utils";

const DAY = zoneFormat({ weekday: "short", month: "short", day: "numeric" });
const WEEKDAY = zoneFormat({ weekday: "narrow" });
/** The bars' height in px. */
const BARS = 80;

/** A runner by its name in the order beside this. */
const runnerName = (provider: string) =>
  provider === "github" ? RUNNER_LABELS.github : providerStyle(provider).name;

/** "Free", "$9.25", "<$0.01", or "—" when no job's cost is known. */
function spent(micros: number | null) {
  if (micros === null) return "—";
  if (micros === 0) return "Free";
  const usd = micros / 1_000_000;
  if (usd < 0.01) return "<$0.01";
  return usd.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export function RouterWeekRail({
  workspaceId,
  repo,
  router,
  children,
}: {
  workspaceId: string;
  /** With neither, the workspace's order. */
  repo?: string;
  router?: string;
  /** More sections, after the week's. */
  children?: ReactNode;
}) {
  const {
    data: week,
    isError,
    isPlaceholderData,
  } = useQuery({
    ...routerWeekQuery(workspaceId, { repo, router }),
    placeholderData: keepPreviousData,
  });
  // The page works without it.
  if (isError && !week) return children;
  return (
    <div
      aria-busy={!week || isPlaceholderData}
      className={cn(
        // A column beside the page, or three across a card where that doesn't fit.
        "grid content-start gap-x-8 sm:max-xl:auto-cols-fr sm:max-xl:grid-flow-col sm:max-xl:rounded-xl sm:max-xl:border sm:max-xl:bg-card sm:max-xl:p-4",
        "max-sm:[&_section]:py-4 xl:[&_section]:py-4 xl:[&>section:first-child]:pt-0 max-sm:[&_section+*]:border-t xl:[&_section+*]:border-t",
        isPlaceholderData && "opacity-60",
      )}
    >
      <Days week={week} />
      {!week || week.providers.length > 0 ? <Providers week={week} /> : null}
      <div className="grid content-start sm:max-xl:gap-4">
        {week && <Failures week={week} activity={!repo && !router} />}
        {children}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="grid content-start gap-2">
      <h2 className={RAIL_HEADING}>{title}</h2>
      {children}
    </section>
  );
}

const colorsOf = (week: RouterWeek) =>
  providerColors(week.providers.map(({ provider }) => provider));

/** How many jobs ran and what they cost, over a bar a day. The same height while it loads. */
function Days({ week }: { week: RouterWeek | undefined }) {
  return (
    <Section title={`Past ${WEEK_DAYS} days`}>
      <p className="flex h-8 items-baseline justify-between gap-3">
        {week && (
          <>
            <span className="text-2xl font-semibold tabular-nums">
              {exact(week.jobs)}{" "}
              <span className="text-sm font-normal text-muted-foreground">
                {week.jobs === 1 ? "job" : "jobs"}
              </span>
            </span>
            {!!week.costMicros && (
              <span className={cn(RAIL_ASIDE, "text-sm")}>{spent(week.costMicros)}</span>
            )}
          </>
        )}
      </p>
      {week ? <Bars week={week} /> : <div style={{ height: BARS + LABEL }} />}
    </Section>
  );
}

/** The weekday under a bar, with the gap over it, in px. */
const LABEL = 22;

/** A bar a day, stacked by runner; hover, tap or focus one for its jobs on each. */
function Bars({ week: { starts, providers, ...week } }: { week: RouterWeek }) {
  // The day under the pointer, by index.
  const [hover, setHover] = useState<number | null>(null);
  const [ref, width] = useWidth<HTMLDivElement>();
  const colors = colorsOf({ ...week, starts, providers });
  const totals = starts.map((_, i) => providers.reduce((sum, { bars }) => sum + bars[i]!, 0));
  const max = Math.max(...totals, 1);
  // Room for the gaps between a bar's parts, so a full one still fits.
  const scale = (BARS - 2 * providers.length) / max;
  const dayOf = (i: number) => starts[i]! + DAY_MS / 2;

  return (
    <div ref={ref} className="relative">
      <div
        className="grid gap-1.5"
        style={{ gridTemplateColumns: `repeat(${starts.length}, minmax(0, 1fr))` }}
        onPointerLeave={(event) => event.pointerType !== "touch" && setHover(null)}
      >
        {starts.map((start, i) => (
          <button
            key={start}
            type="button"
            aria-label={`${DAY.format(dayOf(i))}: ${plural(totals[i]!, "job")}`}
            aria-pressed={hover === i}
            className="grid rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onPointerEnter={() => setHover(i)}
            onClick={() => setHover((h) => (h === i ? null : i))}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(null)}
          >
            <span
              className={cn(
                "flex flex-col-reverse gap-0.5 transition-opacity",
                hover !== null && hover !== i && "opacity-40",
              )}
              style={{ height: BARS }}
            >
              {totals[i] === 0 && <span className="h-0.5 rounded-[2px] bg-border" />}
              {providers.map(({ provider, bars }) =>
                bars[i] ? (
                  <span
                    key={provider}
                    className="shrink-0 rounded-[2px]"
                    style={{
                      height: Math.max(bars[i] * scale, 2),
                      background: colors.get(provider),
                    }}
                  />
                ) : null,
              )}
            </span>
            <span
              aria-hidden
              className="self-end text-center text-[11px] leading-4 text-muted-foreground"
              style={{ height: LABEL, paddingTop: LABEL - 16 }}
            >
              {WEEKDAY.format(dayOf(i))}
            </span>
          </button>
        ))}
      </div>
      {hover !== null && width > 0 && starts[hover] !== undefined && (
        <ChartTip x={((hover + 0.5) * width) / starts.length} y={0} width={width}>
          <TipHead title={DAY.format(dayOf(hover))} aside={plural(totals[hover]!, "job")} />
          {providers.map(({ provider, bars }) =>
            bars[hover] ? (
              <TipRow
                key={provider}
                mark={<Swatch color={colors.get(provider)!} className="size-2" />}
                label={runnerName(provider)}
                value={exact(bars[hover])}
              />
            ) : null,
          )}
        </ChartTip>
      )}
    </div>
  );
}

function Providers({ week }: { week: RouterWeek | undefined }) {
  const colors = week && colorsOf(week);
  return (
    <Section title="Where they ran">
      {week && colors ? (
        <ul className="grid gap-1.5">
          {week.providers.map((each) => (
            <ProviderLine key={each.provider} color={colors.get(each.provider)!} {...each} />
          ))}
        </ul>
      ) : (
        <div className="h-[72px]" />
      )}
    </Section>
  );
}

function ProviderLine({
  provider,
  jobs,
  costMicros,
  color,
}: RouterWeekProvider & { color: string }) {
  return (
    <li className="flex items-center gap-2 text-sm">
      <Swatch color={color} className="size-2" />
      <span className="min-w-0 flex-1 truncate">{runnerName(provider)}</span>
      <span className="tabular-nums">{exact(jobs)}</span>
      <span className={cn(RAIL_ASIDE, "min-w-14 text-right")}>{spent(costMicros)}</span>
    </li>
  );
}

/** Why jobs found nowhere to run: each reason goes where it's fixed. */
function Failures({ week, activity }: { week: RouterWeek; activity: boolean }) {
  return (
    <Section title="Couldn't run">
      {week.failed === 0 ? (
        <p className="text-sm">None</p>
      ) : (
        <div className="grid gap-1.5">
          <ul className="grid">
            {week.reasons.map((reason) => (
              <Reason key={reasonCode(reason)} reason={reason} />
            ))}
          </ul>
          {/* Activity can't show one order's jobs alone. */}
          {activity && (
            <Link
              to="/activity"
              search={{ type: "job", result: "failed", days: WEEK_DAYS }}
              className="text-sm text-go hover:text-go-hover"
            >
              See failed jobs in Activity
            </Link>
          )}
        </div>
      )}
    </Section>
  );
}

// "Machine paused": the row's mark already names the runner.
function shortText(reason: UnroutableReason) {
  const text = reasonAlone(reason);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const ROW = "group -mx-2 flex items-center gap-2 rounded-md px-2 py-1 text-sm";

// One line: runner mark, reason, count. Its tooltip says how it's fixed and when it last happened.
function Reason({ reason }: { reason: UnroutableReason }) {
  const fix = reasonFix(reason);
  const title = [shortText(reason), fix?.label, `Latest ${timeAgo(reason.latest.at)}`]
    .filter(Boolean)
    .join(" · ");
  const body = (
    <>
      <ProviderMark provider={reason.kind === "setup" ? "github" : reason.provider} />
      <span className="min-w-0 flex-1 truncate">{shortText(reason)}</span>
      <span className="tabular-nums">{exact(reason.count)}</span>
    </>
  );
  const linked = cn(ROW, "outline-none hover:bg-muted/60 focus-visible:bg-muted/60");

  if (fix && "to" in fix)
    return (
      <li>
        <Link
          to={fix.to}
          params={"provider" in fix ? { provider: fix.provider } : undefined}
          title={title}
          className={linked}
        >
          {body}
        </Link>
      </li>
    );
  if (fix && "href" in fix)
    return (
      <li>
        <a href={fix.href} target="_blank" rel="noreferrer" title={title} className={linked}>
          {body}
        </a>
      </li>
    );
  return (
    <li title={title} className={ROW}>
      {body}
    </li>
  );
}
