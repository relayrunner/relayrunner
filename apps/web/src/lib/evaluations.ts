// Provider evaluations (apps/api/src/reports/evaluations.ts): a workflow run five times on a provider,
// compared with its recent runs.
import { AUTO_SIZES, labelForSize } from "@relayrunner/providers";
import { api } from "@/lib/api";
import { providerInfo } from "@/lib/provider-catalog";
import type {
  Attempt,
  AttemptJob,
  EvaluationReport,
  EvaluationState,
  EvaluationWorkflow,
  RecentEvaluation,
  Split,
} from "@relayrunner/api-types";
export { ACTIVE_STATES, EVALUATION_RUNS, RECENT_DAYS } from "@relayrunner/api-types";
export type {
  Attempt,
  AttemptJob,
  EvaluationReport,
  EvaluationState,
  EvaluationWorkflow,
  RecentEvaluation,
  Split,
};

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

export interface EvaluationSummary {
  id: string;
  state: EvaluationState;
  provider: string;
  repository: string;
  workflow: string | null;
  workflowPath: string;
  attempt: number;
  runs: number;
  createdAt: number;
}

/** The sizes a provider offers for an evaluation, with the label each gets. */
export function evaluationSizes(provider: string) {
  return AUTO_SIZES.flatMap((vcpus) => {
    const label = labelForSize(provider, vcpus, 0);
    return label ? [{ vcpus, label }] : [];
  }).filter((size, i, all) => all.findIndex((other) => other.label === size.label) === i);
}

export const getEvaluationWorkflows = () =>
  api<{ workflows: EvaluationWorkflow[] }>("/evaluations/workflows").then((r) => r.workflows);

/** The new installation's run history import (apps/api/src/run-history.ts); null when it had none. */
export type RunHistory = { state: "queued" | "running" | "done" | "failed"; runs: number } | null;

export const getRunHistory = () =>
  api<{ history: RunHistory }>("/evaluations/history").then((r) => r.history);

export const listEvaluations = (provider: string) =>
  api<{ evaluations: EvaluationSummary[] }>(
    `/evaluations?provider=${encodeURIComponent(provider)}`,
  ).then((r) => r.evaluations);

/** Every evaluation of a provider, newest first, a page at a time: those started before `before`. */
export const getAllEvaluations = (provider: string, before?: number) =>
  api<{ evaluations: RecentEvaluation[]; more: boolean }>(
    `/evaluations/recent?${new URLSearchParams({
      provider,
      all: "1",
      ...(before ? { before: String(before) } : {}),
    })}`,
  );

export const getEvaluation = (id: string) =>
  api<EvaluationReport>(`/evaluations/${encodeURIComponent(id)}`);

export const startEvaluation = (body: {
  repositoryId: number;
  workflowPath: string;
  /** Its name, for a workflow no run named yet. */
  workflowName?: string;
  provider: string;
  vcpus: number;
  /** With provider MACHINE: which of your machines. */
  machineId?: string;
}) =>
  api<{ id: string }>("/evaluations", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const retryEvaluation = (id: string) =>
  api<{ ok: true }>(`/evaluations/${encodeURIComponent(id)}/retry`, {
    method: "POST",
  });

export const cancelEvaluation = (id: string) =>
  api<{ ok: true }>(`/evaluations/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
  });

/** Where to edit a workflow file on GitHub. */
export const editUrl = (repository: string, ref: string, path: string) =>
  `https://github.com/${repository}/edit/${encodeURIComponent(ref)}/${path}`;

/** A job's page on GitHub. */
export const jobUrl = (report: Pick<EvaluationReport, "repository" | "runId">, jobId: number) =>
  `https://github.com/${report.repository}/actions/runs/${report.runId}/job/${jobId}`;

export const runUrl = (report: Pick<EvaluationReport, "repository" | "runId">, attempt?: number) =>
  report.runId
    ? `https://github.com/${report.repository}/actions/runs/${report.runId}${attempt ? `/attempts/${attempt}` : ""}`
    : null;
