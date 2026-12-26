import type { OverviewJob, OverviewProvider } from "@relayrunner/api-types";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ProviderMark, providerStyle } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { SIGNAL_COPY, type SignalsReport } from "@/lib/signals";
import { rangePhrase, type TimeRange } from "@/lib/time-range";
import { money } from "@/lib/usage";
import { cn, count, elapsed, exact, percent } from "@/lib/utils";

function Panel({
  title,
  note,
  action,
  children,
}: {
  title: string;
  note?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="@container/panel min-w-0 gap-0 py-0 text-sm">
      <div className="flex items-start justify-between gap-2 px-4 py-4">
        <div className="min-w-0">
          <h2 className="text-base leading-5 font-semibold">{title}</h2>
          {note && <p className="mt-0.5 text-[13px] text-muted-foreground">{note}</p>}
        </div>
        {action}
      </div>
      {children}
    </Card>
  );
}

const MORE =
  "flex shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground";
const arrow = <ArrowRightIcon aria-hidden className="size-3.5" />;

function Share({ value, total, jobs = false }: { value: number; total: number; jobs?: boolean }) {
  if (!total) return <span className="text-muted-foreground">—</span>;
  const fraction = value / total;
  return (
    <span className="flex flex-col-reverse items-end justify-end gap-1 tabular-nums @min-[460px]/panel:flex-row @min-[460px]/panel:items-center @min-[460px]/panel:gap-2">
      <span
        aria-hidden
        className="h-1 w-full min-w-8 overflow-hidden rounded-full bg-raised-2 @min-[460px]/panel:h-1.5 @min-[460px]/panel:flex-1"
      >
        <span
          className={cn("block h-full rounded-full", jobs ? "bg-(--job-test)" : "bg-(--job-other)")}
          style={{ width: `${fraction * 100}%` }}
        />
      </span>
      <span className="w-9 text-right">
        {fraction > 0 && fraction < 0.005 ? "<1%" : percent(fraction)}
      </span>
    </span>
  );
}

/** A panel by its name, while its rows load. */
export function BreakdownPending({ title }: { title: string }) {
  return (
    <Panel title={title}>
      <div aria-busy aria-label="Loading" className="grid animate-pulse gap-9 px-4 pt-1 pb-5">
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="h-5 rounded bg-raised-2" />
        ))}
      </div>
    </Panel>
  );
}

type Period = { range: TimeRange };

/** Providers listed in the routing mix before "Show more". */
const PROVIDERS_SHOWN = 5;

// Where jobs ran: each provider's share of the jobs and of the spend, side by side, so a provider
// that runs few jobs but costs most of the money stands out. The busiest providers come first.
export function Providers({ providers, range }: { providers: OverviewProvider[] } & Period) {
  const [all, setAll] = useState(false);
  const shown = all ? providers : providers.slice(0, PROVIDERS_SHOWN);
  const jobs = providers.reduce((sum, p) => sum + p.jobs, 0);
  const cost = providers.reduce((sum, p) => sum + p.cost, 0);
  return (
    <Panel
      title="Routing mix"
      action={
        <Link to="/usage" search={{ range, flow: "jobs" }} className={MORE}>
          View usage {arrow}
        </Link>
      }
    >
      <table className="mb-1 w-full text-right tabular-nums">
        <thead className="text-xs text-muted-foreground">
          <tr className="[&_th]:px-4 [&_th]:pb-2 [&_th]:font-normal">
            <th className="text-left">Provider</th>
            <th>Jobs</th>
            <th>Spend</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line-soft border-t border-line-soft">
          {shown.map((p) => (
            <tr key={p.provider}>
              <th scope="row" className="py-2.5 pl-4 text-left font-medium">
                <span className="flex items-center gap-2">
                  <ProviderMark provider={p.provider} />
                  {providerStyle(p.provider).name}
                </span>
              </th>
              <td
                className="w-[30%] px-4 @min-[460px]/panel:w-[34%]"
                title={`${exact(p.jobs)} jobs`}
              >
                <Share value={p.jobs} total={jobs} jobs />
              </td>
              <td className="w-[30%] px-4 @min-[460px]/panel:w-[34%]" title={money(p.cost)}>
                <Share value={p.cost} total={cost} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {providers.length > PROVIDERS_SHOWN && (
        <div className="border-t border-line-soft px-2 py-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-muted-foreground"
            onClick={() => setAll(!all)}
          >
            {all ? "Show fewer" : `Show ${providers.length - PROVIDERS_SHOWN} more`}
          </Button>
        </div>
      )}
    </Panel>
  );
}

const cents = (value: number) =>
  `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// The signals that turned something up, the most time first, each linking to the Signals page.
export function Signals({ signals, range }: { signals: SignalsReport | null } & Period) {
  const found = signals?.signals ?? [];
  const shown = found.slice(0, 4);
  const checks = Object.keys(SIGNAL_COPY).length;
  return (
    <Panel
      title="Signals"
      note={
        signals
          ? `${checks - found.length} of ${checks} checks passed.`
          : "Signals didn't load. Try again in a moment."
      }
      action={
        <Link to="/signals" search={{ range }} className={MORE}>
          View all {found.length || null} {arrow}
        </Link>
      }
    >
      {signals && found.length === 0 && (
        <p className="px-4 pb-4 text-muted-foreground">
          Every check passed in {rangePhrase(range)}.
        </p>
      )}
      {shown.length > 0 && (
        <ul className="divide-y divide-line-soft border-t border-line-soft">
          {shown.map((signal) => {
            const copy = SIGNAL_COPY[signal.id];
            return (
              <li key={signal.id}>
                <Link
                  to="/signals"
                  search={{ range }}
                  className="group grid grid-cols-[auto_1fr_auto] gap-x-3 px-4 py-3 hover:bg-raised-2/50"
                >
                  <span aria-hidden className="mt-1.5 size-2 rounded-full bg-run" />
                  <span className="grid min-w-0 gap-0.5">
                    <span className="font-medium">{copy.title}</span>
                    <span className="line-clamp-2 text-[13px] text-muted-foreground @min-[460px]/panel:truncate">
                      {copy.found(signal.count)}
                    </span>
                  </span>
                  <span className="text-right text-[13px] whitespace-nowrap tabular-nums">
                    {count(signal.minutes)}
                    <span className="text-muted-foreground"> min</span>
                    {copy.spend !== false && signal.cost > 0 && (
                      <span className="block text-xs text-muted-foreground">
                        {cents(signal.cost)}
                      </span>
                    )}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

// The jobs and `cost`, the range's spend, are at list price: included minutes cover whichever jobs
// ran first in a month, which says nothing about the job.
export function TopJobs({ jobs, cost, range }: { jobs: OverviewJob[]; cost: number } & Period) {
  const shown = jobs.filter((j) => j.cost > 0);
  const share = cost ? shown.reduce((sum, j) => sum + j.cost, 0) / cost : 0;
  return (
    <Panel
      title="Top jobs by spend"
      action={
        shown.length > 0 && (
          <span className="text-[13px] text-muted-foreground">{percent(share)} of spend</span>
        )
      }
    >
      {shown.length ? (
        <table className="mb-1 w-full text-right tabular-nums">
          <thead className="text-xs text-muted-foreground">
            <tr className="[&_th]:px-4 [&_th]:pb-2 [&_th]:font-normal">
              <th className="text-left">Job</th>
              <th className="hidden text-left @min-[780px]/panel:table-cell">
                Repository and workflow
              </th>
              <th className="hidden @min-[560px]/panel:table-cell">Runs</th>
              <th className="hidden @min-[560px]/panel:table-cell">Avg. duration</th>
              <th>Spend</th>
              <th className="w-1/4">Share</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line-soft border-t border-line-soft">
            {shown.map((job, i) => {
              const ref = [job.repository, job.workflow].filter(Boolean).join(" · ");
              return (
                <tr
                  key={JSON.stringify([job.repository, job.workflow, job.job])}
                  className="[&_td]:px-4"
                >
                  <th scope="row" className="py-2.5 pl-4 text-left font-normal">
                    <div className="flex items-baseline gap-3">
                      <span className="text-xs text-muted-foreground">{i + 1}</span>
                      <div className="wrap-anywhere">
                        <Link
                          to="/history"
                          search={{ range, view: "jobs", repo: job.repository, q: job.job }}
                          className="font-medium hover:underline"
                        >
                          {job.job}
                        </Link>
                        <div className="text-xs text-muted-foreground @min-[780px]/panel:hidden">
                          {ref}
                        </div>
                        <div className="text-xs text-muted-foreground @min-[560px]/panel:hidden">
                          {exact(job.runs)} runs · {elapsed(job.avgMs)} avg.
                        </div>
                      </div>
                    </div>
                  </th>
                  <td className="hidden text-left wrap-anywhere text-muted-foreground @min-[780px]/panel:table-cell">
                    {ref}
                  </td>
                  <td className="hidden @min-[560px]/panel:table-cell">{exact(job.runs)}</td>
                  <td className="hidden @min-[560px]/panel:table-cell">{elapsed(job.avgMs)}</td>
                  <td className="font-medium">{money(job.cost)}</td>
                  <td>
                    <Share value={job.cost} total={cost} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="px-4 pb-4 text-muted-foreground">These jobs had no estimated spend.</p>
      )}
    </Panel>
  );
}
