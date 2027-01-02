// A provider page's tables: the machines it sells with the workspace's jobs on each, and the
// workflows whose jobs ran there most.
import {
  type CatalogRow,
  priceAt,
  type RatePrices,
  runnerPlatform,
  runnerSize,
  sizeText,
} from "@relayrunner/providers";
import { minuteText } from "@relayrunner/providers/runner-table";
import { type ReactNode, useState } from "react";
import { runnerName } from "@/components/providers";
import { RunnerLink } from "@/components/runner-link";
import { WorkflowLink } from "@/components/workflow-link";
import type { Comparison } from "@/lib/github-comparison";
import { clock, medianText } from "@/lib/job-times";
import {
  costText,
  type ProviderReport,
  type ProviderRunner,
  rateName,
  rateText,
} from "@/lib/providers";
import { cn, count } from "@/lib/utils";

const TH =
  "py-2 pl-4 text-right whitespace-nowrap text-xs font-normal text-muted-foreground first:pl-0 first:text-left";
const TD = "py-2.5 pl-4 text-right whitespace-nowrap tabular-nums first:pl-0 first:text-left";
const PHONE = "hidden @min-[34rem]/list:table-cell";

// How many machines show before "Show more" when no job has run on any.
const FIRST = 6;

// One colour per system.
const PLATFORM_COLORS: Record<CatalogRow["platform"], string> = {
  linux: "var(--job-test)",
  arm: "var(--job-lint)",
  windows: "var(--job-build)",
  "windows-arm": "var(--job-other)",
  macos: "var(--rr-ink-2)",
  gpu: "var(--job-deploy)",
};

export type Machine = {
  key: string;
  platform: CatalogRow["platform"] | null;
  /** "Linux x64", or the runner's own name when the provider doesn't list it. */
  system: string;
  /** "4 vCPU", with what sets it apart from another of its size. */
  detail: string | null;
  title: string;
  usd: number | null;
  /** The workspace's jobs on it, when it had any. */
  runner?: ProviderRunner;
};

// Runners are matched to jobs by system and size: a job's label can name another image of the
// same runner (blacksmith-4vcpu-ubuntu-2204 is the catalog's -2404 at the same price). GitHub's
// runners already go by the rate the catalog lists.
function matchKey(provider: string, label: string) {
  if (provider === "github") return label;
  const vcpus = runnerSize(provider, label)?.vcpus;
  return vcpus ? `${runnerPlatform(provider, label)}:${vcpus}` : label;
}

/** The machines jobs ran on, busiest first, then the rest the provider sells. */
export function machinesOf(
  { provider, runners }: Pick<ProviderReport, "provider" | "runners">,
  catalog: CatalogRow[],
): Machine[] {
  const listed = catalog.flatMap((row) =>
    row.runners.map((runner) => ({ row, runner, key: matchKey(provider, runner.label) })),
  );
  const vcpus = (size: { vcpus: number } | null | undefined) => size && `${size.vcpus} vCPU`;
  const used = runners.map((runner): Machine => {
    const label = runner.key.slice(runner.key.indexOf(":") + 1);
    const key = matchKey(provider, label);
    const match =
      listed.find((item) => item.runner.label === label) ?? listed.find((item) => item.key === key);
    const name = runnerName(provider, runner.label);
    const platform = match?.row.platform ?? runnerPlatform(provider, label);
    // Two images of one machine are two rows, so each says which it is.
    const twin = runners.some(
      (other) =>
        other !== runner && matchKey(provider, other.key.slice(other.key.indexOf(":") + 1)) === key,
    );
    const system = match?.row.name ?? catalog.find((row) => row.platform === platform)?.name;
    const size = vcpus(match?.runner.size ?? runner.size ?? runnerSize(provider, label));
    return {
      key: runner.key,
      platform,
      system: system ?? name,
      detail: system
        ? [size ?? name, match?.runner.note, twin && size && name].filter(Boolean).join(" · ")
        : null,
      title: runner.label,
      usd: runner.perMinute,
      runner,
    };
  });
  const ran = new Set(runners.map((r) => matchKey(provider, r.key.slice(r.key.indexOf(":") + 1))));
  const rest = listed
    .filter((item) => !ran.has(item.key))
    .map(({ row, runner }): Machine => ({
      key: `${row.name}/${runner.label}`,
      platform: row.platform,
      system: row.name,
      detail: [vcpus(runner.size) ?? runner.name, runner.note].filter(Boolean).join(" · ") || null,
      title: [runner.name ?? "Larger runner, named by your org", sizeText(runner.size)]
        .filter(Boolean)
        .join(" · "),
      usd: runner.usd,
    }));
  return [...used, ...rest];
}

const NONE = <span className="text-muted-foreground">—</span>;

const versus = (usd: number | null, github: number | null | undefined) => {
  if (!usd || !github) return NONE;
  const percent = Math.round((1 - usd / github) * 100);
  return percent === 0 ? "Same" : `${Math.abs(percent)}% ${percent > 0 ? "less" : "more"}`;
};

/** Machines as rows: what each costs a minute, and how the workspace's jobs did on it. */
export function Machines({
  machines,
  compare,
}: {
  machines: Machine[];
  /** Without jobs to show: GitHub's price for each, by its key. */
  compare?: Map<string, Comparison>;
}) {
  const used = machines.filter((m) => m.runner).length;
  const [all, setAll] = useState(false);
  const first = used || FIRST;
  const shown = all ? machines : machines.slice(0, first);
  const rest = machines.length - first;
  // GitHub sells no Mac or GPU in most of the sizes others do.
  const priced = [...(compare?.values() ?? [])].some(({ githubUsd }) => githubUsd !== null);
  return (
    <div className="@container/list">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b">
            <th className={TH}>Machine</th>
            <th className={TH}>Per minute</th>
            {used > 0 && (
              <>
                <th className={TH}>Jobs</th>
                <th className={cn(TH, PHONE)}>Typical job</th>
                <th className={cn(TH, PHONE)}>Queue wait</th>
                <th className={TH}>Est. cost</th>
              </>
            )}
            {compare && (
              <>
                <th className={cn(TH, PHONE)}>Memory</th>
                {priced && <th className={cn(TH, PHONE)}>GitHub</th>}
                {priced && <th className={TH}>Vs GitHub</th>}
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {shown.map(({ key, platform, system, detail, title, usd, runner }) => {
            const beside = compare?.get(key);
            const name = (
              <>
                {system} {detail && <span className="text-muted-foreground">{detail}</span>}
              </>
            );
            return (
              <tr key={key} className="border-b last:border-0">
                <td className={TD}>
                  <span
                    aria-hidden
                    className="mr-2.5 inline-block size-2 rounded-full bg-muted-foreground"
                    style={platform ? { background: PLATFORM_COLORS[platform] } : undefined}
                  />
                  {runner ? (
                    <RunnerLink runner={runner} mark={false}>
                      {name}
                    </RunnerLink>
                  ) : (
                    <span title={title}>{name}</span>
                  )}
                </td>
                <td className={cn(TD, "text-muted-foreground")}>{usd ? minuteText(usd) : "—"}</td>
                {used > 0 && (
                  <>
                    <td className={TD}>{runner ? count(runner.jobs) : NONE}</td>
                    <td className={cn(TD, PHONE, "text-muted-foreground")}>
                      {runner ? medianText(runner.stat) : "—"}
                    </td>
                    <td className={cn(TD, PHONE, "text-muted-foreground")}>
                      {runner ? clock(runner.stat.waitMs) : "—"}
                    </td>
                    <td className={TD}>{runner ? costText(runner) : NONE}</td>
                  </>
                )}
                {compare && (
                  <>
                    <td className={cn(TD, PHONE, "text-muted-foreground")}>
                      {beside?.memoryGb ? `${beside.memoryGb} GB` : "—"}
                    </td>
                    {priced && (
                      <>
                        <td className={cn(TD, PHONE, "text-muted-foreground")}>
                          {beside?.githubUsd ? minuteText(beside.githubUsd) : "—"}
                        </td>
                        <td className={TD}>{versus(usd, beside?.githubUsd)}</td>
                      </>
                    )}
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {rest > 0 && (
        <MoreButton onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${rest} more ${rest === 1 ? "machine" : "machines"}`}
        </MoreButton>
      )}
    </div>
  );
}

export function MoreButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mt-3 w-fit text-sm text-muted-foreground hover:text-foreground"
    >
      {children}
    </button>
  );
}

/** Today's list prices for a provider operators added, which has prices but no machine catalog. */
export function ListPrices({ prices }: { prices: RatePrices[] }) {
  const now = Date.now();
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b">
          <th className={TH}>Machine</th>
          <th className={TH}>Per minute</th>
        </tr>
      </thead>
      <tbody>
        {prices.map(({ rate, per, history }) => (
          <tr key={rate} className="border-b last:border-0">
            <td className={TD}>{rateName(rate)}</td>
            <td className={cn(TD, "text-muted-foreground")}>
              {rateText(priceAt(history, now)?.usd ?? null)}
              {per === "vcpu" && " per vCPU"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The workflows that sent the most jobs here. */
export function Workflows({ workflows }: Pick<ProviderReport, "workflows">) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b">
          <th className={TH}>Workflow</th>
          <th className={TH}>Jobs</th>
        </tr>
      </thead>
      <tbody>
        {workflows.map(({ repository, workflow, jobs }) => (
          <tr key={`${repository}/${workflow}`} className="border-b last:border-0">
            <td className={cn(TD, "w-full max-w-0 truncate")}>
              <WorkflowLink repository={repository} workflow={workflow} />
              <span className="ml-2 text-xs text-muted-foreground">{repository}</span>
            </td>
            <td className={TD}>{count(jobs)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
