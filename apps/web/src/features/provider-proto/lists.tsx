// Prototype lists: workflows, machines, plans.
import { providerPlans } from "@relayrunner/providers";
import { minuteText } from "@relayrunner/providers/runner-table";
import { useState } from "react";
import { PLATFORM_COLORS } from "@/components/machine-prices";
import { WorkflowLink } from "@/components/workflow-link";
import { clock, medianText } from "@/lib/job-times";
import type { ProviderReport } from "@/lib/providers";
import { costText } from "@/lib/providers";
import { cn, count } from "@/lib/utils";
import { machineTitle, reportRow, type Used } from "./shared";

const TH =
  "py-2 pl-4 text-right whitespace-nowrap text-xs font-normal text-muted-foreground first:pl-0 first:text-left";
const TD = "py-2.5 pl-4 text-right whitespace-nowrap tabular-nums first:pl-0 first:text-left";
const PHONE = "hidden @min-[34rem]/list:table-cell";

/** The workflows whose jobs ran here most. */
export function Workflows({ report }: { report: ProviderReport }) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b">
          <th className={TH}>Workflow</th>
          <th className={TH}>Jobs</th>
        </tr>
      </thead>
      <tbody>
        {report.workflows.map(({ repository, workflow, jobs }) => (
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

/** Machines as rows: what each costs, and how the workspace's jobs did on it. */
export function MachineList({ report, machines }: { report: ProviderReport; machines: Used[] }) {
  const used = machines.filter((m) => m.jobs > 0);
  const start = used.length || Math.min(machines.length, 6);
  const [all, setAll] = useState(false);
  const shown = all ? machines : machines.slice(0, start);
  const rest = machines.length - start;
  return (
    <div className="@container/list">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b">
            <th className={TH}>Machine</th>
            <th className={TH}>Per minute</th>
            {used.length > 0 && (
              <>
                <th className={TH}>Jobs</th>
                <th className={cn(TH, PHONE)}>Typical job</th>
                <th className={cn(TH, PHONE)}>Queue wait</th>
                <th className={TH}>Cost</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {shown.map((m) => {
            const row = reportRow(report, m);
            return (
              <tr key={`${m.system}/${m.label}`} className="border-b last:border-0">
                <td className={TD} title={m.label}>
                  <span
                    aria-hidden
                    className="mr-2.5 inline-block size-2 rounded-full"
                    style={{ background: PLATFORM_COLORS[m.platform as "linux"] }}
                  />
                  {m.system} <span className="text-muted-foreground">{machineTitle(m)}</span>
                </td>
                <td className={cn(TD, "text-muted-foreground")}>
                  {m.usd ? minuteText(m.usd) : "—"}
                </td>
                {used.length > 0 && (
                  <>
                    <td className={TD}>
                      {m.jobs ? count(m.jobs) : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className={cn(TD, PHONE, "text-muted-foreground")}>
                      {row ? medianText(row.stat) : "—"}
                    </td>
                    <td className={cn(TD, PHONE, "text-muted-foreground")}>
                      {row ? clock(row.stat.waitMs) : "—"}
                    </td>
                    <td className={TD}>
                      {row ? costText(row) : <span className="text-muted-foreground">—</span>}
                    </td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {rest > 0 && (
        <button
          type="button"
          onClick={() => setAll(!all)}
          className="mt-3 text-sm text-muted-foreground hover:text-foreground"
        >
          {all ? "Show fewer" : `Show ${rest} more ${rest === 1 ? "machine" : "machines"}`}
        </button>
      )}
    </div>
  );
}

const fee = (usd: number | null | undefined) =>
  usd === undefined
    ? ""
    : usd === null
      ? "Contact sales"
      : usd
        ? `$${usd.toLocaleString("en-US")}/mo`
        : "No fee";

export function Plans({ provider, first = Infinity }: { provider: string; first?: number }) {
  const info = providerPlans(provider);
  const [all, setAll] = useState(false);
  if (!info) return null;
  const shown = all ? info.plans : info.plans.slice(0, first);
  return (
    <div className="grid gap-3">
      <ul className="grid gap-3 text-sm">
        {shown.map((plan) => (
          <li key={plan.name} className="grid gap-0.5">
            <span className="flex items-baseline justify-between gap-3">
              <span>{plan.name}</span>
              <span className="text-muted-foreground tabular-nums">{fee(plan.feeUsd)}</span>
            </span>
            <span className="text-xs text-muted-foreground">{plan.included}</span>
          </li>
        ))}
      </ul>
      {info.plans.length > first && (
        <button
          type="button"
          onClick={() => setAll(!all)}
          className="w-fit text-sm text-muted-foreground hover:text-foreground"
        >
          {all ? "Show fewer" : `Show ${info.plans.length - first} more`}
        </button>
      )}
    </div>
  );
}
