// PROTOTYPE, not for merging: three directions for the Providers page.
import {
  cellKey,
  minuteText,
  TABLE_PLATFORMS,
  TABLE_SIZES,
  type TablePlatform,
  type TableSize,
} from "@relayrunner/providers/runner-table";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { ProviderMark } from "@/components/providers";
import { OptionPicker } from "@/components/range-picker";
import { StackedBars } from "@/components/stacked-bars";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { MoreButton } from "@/features/provider/machines";
import { clock } from "@/lib/job-times";
import { providerInfo } from "@/lib/provider-catalog";
import { costText } from "@/lib/providers";
import { startOfDay } from "@/lib/time-zone";
import { minutes, money } from "@/lib/usage";
import { cn, count } from "@/lib/utils";
import {
  BalanceMark,
  Connect,
  Name,
  PHONE,
  type Row,
  RouterCell,
  Section,
  TD,
  TH,
  type View,
} from "./data";

const FIRST = 8;
const totals = ({ overview: { providers } }: View) => ({
  cost: providers.reduce((n, p) => n + p.cost, 0),
  minutes: providers.reduce((n, p) => n + p.billedMinutes, 0),
  jobs: providers.reduce((n, p) => n + p.jobs, 0),
});
const share = (row: Row, all: number) =>
  row.usage && all ? `${Math.round((row.usage.billedMinutes / all) * 100)}%` : "—";
const busiest = (view: View) =>
  view.overview.providers
    .filter((p) => p.billedMinutes > 0)
    .toSorted((a, b) => b.billedMinutes - a.billedMinutes);

function Dot({ color }: { color?: string }) {
  return (
    <span
      aria-hidden
      className="mr-3 inline-block size-2 shrink-0 rounded-full"
      style={{ background: color ?? "transparent" }}
    />
  );
}

function Totals({ view }: { view: View }) {
  const all = totals(view);
  const items: [string, ReactNode][] = [
    ["Est. cost", money(all.cost)],
    ["Billed minutes", minutes(all.minutes)],
    ["Jobs", count(all.jobs)],
  ];
  return (
    <div className="flex flex-wrap gap-x-12 gap-y-3">
      {items.map(([label, value]) => (
        <div key={label} className="grid gap-0.5">
          <span className="text-xs text-muted-foreground">{label}</span>
          <span className="text-xl font-semibold tabular-nums">{value}</span>
        </div>
      ))}
    </div>
  );
}

// ─── A: your usage, your providers, then the ones to add ───────────────────────────────────────

const MACHINES = TABLE_PLATFORMS.flatMap(({ id, label }) =>
  id === "macos"
    ? [{ value: "macos-2", label, platform: id, size: 2 as TableSize }]
    : TABLE_SIZES.map((size) => ({
        value: `${id}-${size}`,
        label: `${label}, ${size} vCPU`,
        platform: id as TablePlatform,
        size,
      })),
);

export function DirectionA(view: View) {
  const { overview, yours, others, colors, setup } = view;
  const all = totals(view);
  const [pick, setPick] = useState(MACHINES[0]!.value);
  const [more, setMore] = useState(false);
  const machine = MACHINES.find((m) => m.value === pick)!;
  const cellOf = (row: Row) => row.prices?.cells[cellKey(machine.platform, machine.size)];
  // A provider that doesn't sell the picked machine drops out; one with no list price stays.
  const sold = others
    .filter((row) => !row.prices || cellOf(row))
    .toSorted(
      (a, b) =>
        Number(a.hidden) - Number(b.hidden) ||
        (cellOf(a)?.usd ?? Infinity) - (cellOf(b)?.usd ?? Infinity) ||
        a.name.localeCompare(b.name),
    );
  const shown = more ? sold : sold.slice(0, FIRST);
  return (
    <section>
      <PageHeader title="Providers" action={view.rangePicker} />
      <div className="grid gap-10">
        {all.jobs > 0 && (
          <div className="grid gap-5 rounded-xl border bg-card p-4">
            <Totals view={view} />
            <StackedBars
              buckets={overview.buckets.map((b) => ({
                start: Math.max(b.start, startOfDay(overview.from)),
                values: b.minutes,
              }))}
              bucketMs={overview.bucketMs}
              series={busiest(view).map((p) => ({
                key: p.provider,
                label: providerInfo(p.provider).name,
                color: colors.get(p.provider)!,
              }))}
              format={(value) => `${minutes(value)} min`}
              label="Billed minutes by provider"
              totalText={(total) => `${minutes(total)} min`}
              areas
            />
          </div>
        )}

        <Section title="Your providers">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b">
                <th className={TH}>Provider</th>
                <th className={cn(TH, PHONE)}>Share</th>
                <th className={TH}>Jobs</th>
                <th className={cn(TH, PHONE)}>Queue wait</th>
                <th className={TH}>Est. cost</th>
                <th className={cn(TH, PHONE, "w-40")}>Router</th>
              </tr>
            </thead>
            <tbody>
              {yours.map((row) => (
                <tr key={row.id} className="border-b last:border-0">
                  <td className={TD}>
                    <Dot color={row.usage && colors.get(row.id)} />
                    <Name row={row} />
                  </td>
                  <td className={cn(TD, PHONE, "text-muted-foreground")}>
                    {share(row, all.minutes)}
                  </td>
                  <td className={TD}>{row.usage ? count(row.usage.jobs) : "—"}</td>
                  <td className={cn(TD, PHONE, "text-muted-foreground")}>
                    {row.usage ? clock(row.usage.stat.waitMs) : "—"}
                  </td>
                  <td className={TD}>{row.usage ? costText(row.usage) : "—"}</td>
                  <td className={cn(TD, PHONE)}>
                    <RouterCell row={row} setup={setup} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>

        {others.length > 0 && (
          <Section
            title="Add a provider"
            aside={
              <Select value={pick} onValueChange={setPick}>
                <SelectTrigger size="sm" aria-label="Machine to price">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MACHINES.map((m) => (
                    <SelectItem key={m.value} value={m.value}>
                      {m.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          >
            <div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className={TH}>Provider</th>
                    <th className={TH}>Per minute</th>
                    <th className={cn(TH, PHONE, "pl-12 text-left")}>Free</th>
                    <th className={cn(TH, "w-40")}>
                      <span className="sr-only">Connect</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((row) => {
                    const cell = cellOf(row);
                    return (
                      <tr key={row.id} className="border-b last:border-0">
                        <td className={TD}>
                          <Name row={row} />
                        </td>
                        <td className={TD} title={cell?.label}>
                          {cell ? minuteText(cell.usd) : "—"}
                        </td>
                        <td className={cn(TD, PHONE, "pl-12 text-left text-muted-foreground")}>
                          {row.prices
                            ? row.prices.free === "None"
                              ? "—"
                              : row.prices.free
                            : row.why}
                        </td>
                        <td className={TD}>
                          <span className="inline-flex items-center gap-4">
                            {row.balance && (
                              <span className={PHONE}>
                                <BalanceMark />
                              </span>
                            )}
                            <Connect row={row} />
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {sold.length > FIRST && (
                <MoreButton onClick={() => setMore(!more)}>
                  {more ? "Show fewer" : `Show ${sold.length - FIRST} more`}
                </MoreButton>
              )}
            </div>
          </Section>
        )}
      </div>
    </section>
  );
}

// ─── B: one share bar, a line per provider, and the rest as a directory ────────────────────────

function Spark({ values, color }: { values: number[]; color: string }) {
  const max = Math.max(...values, 1);
  const points = values.map(
    (v, i) => `${(i / Math.max(values.length - 1, 1)) * 120},${23 - (v / max) * 21}`,
  );
  return (
    <svg aria-hidden viewBox="0 0 120 24" className="ml-auto h-6 w-30">
      <polyline
        points={points.join(" ")}
        fill="none"
        stroke={color}
        strokeWidth={1.5}
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Its price for the one machine the list compares. */
const smallLinux = (row: Row) => {
  const cell = row.prices?.cells[cellKey("linux", 2)];
  return cell ? minuteText(cell.usd) : "—";
};

export function DirectionB(view: View) {
  const { overview, yours, others, colors, setup } = view;
  const all = totals(view);
  return (
    <section>
      <PageHeader title="Providers" action={view.rangePicker} />
      <div className="grid gap-12">
        <div className="grid gap-6">
          {all.jobs > 0 && (
            <div className="grid gap-5">
              <Totals view={view} />
              <div
                className="flex h-3 gap-0.5 overflow-hidden rounded-full"
                role="img"
                aria-label={busiest(view)
                  .map((p) => `${providerInfo(p.provider).name} ${minutes(p.billedMinutes)} min`)
                  .join(", ")}
              >
                {busiest(view).map((p) => (
                  <span
                    key={p.provider}
                    title={`${providerInfo(p.provider).name}: ${minutes(p.billedMinutes)} min`}
                    style={{ flexGrow: p.billedMinutes, background: colors.get(p.provider) }}
                  />
                ))}
              </div>
            </div>
          )}
          <table className="w-full text-sm">
            <tbody>
              {yours.map((row) => (
                <tr key={row.id} className="border-b last:border-0">
                  <td className={cn(TD, "py-3.5")}>
                    <Name row={row} />
                  </td>
                  <td className={cn(TD, PHONE, "w-40")}>
                    {row.usage && (
                      <Spark
                        values={overview.buckets.map((b) => b.minutes[row.id] ?? 0)}
                        color={colors.get(row.id)!}
                      />
                    )}
                  </td>
                  <td className={cn(TD, PHONE, "w-32 text-muted-foreground")}>
                    {row.usage ? `${count(row.usage.jobs)} jobs` : "No jobs"}
                  </td>
                  <td className={cn(TD, "sm:w-28")}>{row.usage ? costText(row.usage) : ""}</td>
                  <td className={cn(TD, PHONE, "w-36")}>
                    <RouterCell row={row} setup={setup} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {others.length > 0 && (
          <Section
            title="More providers"
            aside={
              <span className="text-xs text-muted-foreground">Linux x64, 2 vCPU, per minute</span>
            }
          >
            <ul className="grid gap-x-12 sm:grid-cols-2 xl:grid-cols-3">
              {others.map((row) => (
                <li key={row.id}>
                  <Link
                    to="/providers/$provider"
                    params={{ provider: row.id }}
                    className="group flex items-center gap-3 border-b py-2.5 text-sm"
                  >
                    <ProviderMark provider={row.id} className="size-6 shrink-0 rounded-md" />
                    <span className="min-w-0 flex-1 truncate group-hover:underline">
                      {row.name}
                      {row.hidden && (
                        <span className="ml-2 text-xs text-muted-foreground">Hidden</span>
                      )}
                    </span>
                    <span className="text-muted-foreground tabular-nums">{smallLinux(row)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>
    </section>
  );
}

// ─── C: every size's price side by side, yours first ───────────────────────────────────────────

const PLATFORMS = TABLE_PLATFORMS.map((p) => ({ value: p.id, label: p.label }));

export function DirectionC(view: View) {
  const { yours, others, setup } = view;
  const [platform, setPlatform] = useState<TablePlatform>("linux");
  const all = totals(view);
  const mac = platform === "macos";
  const columns = mac
    ? [{ key: "macos", label: "Per minute" }]
    : TABLE_SIZES.map((n) => ({ key: cellKey(platform, n), label: `${n} vCPU` }));
  const sells = (row: Row) => columns.some((c) => row.prices?.cells[c.key]);
  const low = new Map(
    columns.map((c) => [
      c.key,
      Math.min(
        ...[...yours, ...others].flatMap((r) =>
          r.hidden ? [] : (r.prices?.cells[c.key]?.usd ?? []),
        ),
      ),
    ]),
  );
  const body = (rows: Row[], mine: boolean) =>
    rows.map((row) => (
      <tr key={row.id} className="border-b last:border-0">
        <td className={TD}>
          <Name row={row} />
        </td>
        {columns.map((c, i) => {
          const cell = row.prices?.cells[c.key];
          return (
            <td
              key={c.key}
              title={cell?.label}
              className={cn(
                TD,
                i > 0 && PHONE,
                !cell && "text-muted-foreground",
                cell && cell.usd === low.get(c.key) && !row.hidden && "font-semibold text-go",
              )}
            >
              {cell ? minuteText(cell.usd) : "—"}
              {mac && cell && (
                <span className="ml-2 text-xs text-muted-foreground">{cell.vcpus} vCPU</span>
              )}
            </td>
          );
        })}
        <td className={cn(TD, "w-40")}>
          {mine ? <RouterCell row={row} setup={setup} /> : <Connect row={row} />}
        </td>
      </tr>
    ));
  const group = (title: string, rows: Row[], mine: boolean) =>
    rows.length > 0 && (
      <tbody>
        <tr>
          <th
            scope="rowgroup"
            colSpan={columns.length + 2}
            className="pt-8 pb-2 text-left text-base font-semibold"
          >
            {title}
          </th>
        </tr>
        {body(rows, mine)}
      </tbody>
    );
  return (
    <section>
      <PageHeader title="Providers" action={view.rangePicker} />
      <div className="grid gap-8">
        {all.jobs > 0 && <Totals view={view} />}
        <div>
          <OptionPicker
            label="Platform"
            options={PLATFORMS}
            value={platform}
            onChange={setPlatform}
          />
          <table className="mt-4 w-full text-sm">
            <thead>
              <tr className="border-b">
                <th className={TH}>Price per minute</th>
                {columns.map((c, i) => (
                  <th key={c.key} className={cn(TH, i > 0 && PHONE)}>
                    {c.label}
                  </th>
                ))}
                <th className={TH}>
                  <span className="sr-only">Setup</span>
                </th>
              </tr>
            </thead>
            {group("Your providers", yours, true)}
            {group(
              "Not connected",
              others.filter((r) => !r.prices || sells(r)),
              false,
            )}
          </table>
        </div>
      </div>
    </section>
  );
}
