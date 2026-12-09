// Benchmarks of your own machines: what the pages call one, and which machines you can run one on.
// Kept out of lib/evaluations.ts, which the dashboard's first load imports.
import { api } from "@/lib/api";
import type { EvaluationReport } from "@/lib/evaluations";
import { providerInfo } from "@/lib/provider-catalog";

/** The `provider` of a benchmark on one of your own machines. */
export const MACHINE = "machine";

/** What an evaluation ran on, as a page names it: the provider, or the machine. */
export const evaluatedName = (report: Pick<EvaluationReport, "provider" | "machine">) =>
  report.provider === MACHINE
    ? (report.machine?.name ?? "your machine")
    : providerInfo(report.provider).name;

/** One of your own connected machines, which you can benchmark (GET /evaluations/machines). */
export interface EvaluableMachine {
  id: string;
  name: string;
  os: string | null;
  arch: string | null;
  isolatedOs: string | null;
  cpuCores: number | null;
  paused: boolean;
  online: boolean;
  slots: number;
  running: number;
}

export const getEvaluableMachines = () =>
  api<{ machines: EvaluableMachine[] }>("/evaluations/machines").then((r) => r.machines);
