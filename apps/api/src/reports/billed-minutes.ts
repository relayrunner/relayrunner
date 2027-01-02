// The minutes a runner's jobs are billed for. Most services bill like GitHub, each job rounded up to
// a whole minute, which is what BILLED_MINUTES sums in SQL. Some bill by the second
// (`billedBySecond` in provider.json), and for those a report uses the jobs' run time instead.
import {
  billedJobSeconds,
  billsBySecond,
  isProviderId,
  labelOfEnvironment,
  providerOfEnvironment,
} from "@relayrunner/providers";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { environmentFor } from "./environments.ts";

/** The provider and label a job's labels name, or null for a machine or a label nobody claims. */
function billedRunner(labels: string[], runnerGroupName: string | null) {
  const { key } = environmentFor(labels, runnerGroupName, null);
  const provider = providerOfEnvironment(key, isCatalogProvider);
  return isProviderId(provider) ? { provider, label: labelOfEnvironment(key) } : null;
}

/**
 * Reads the milliseconds billed for a report's rows of jobs, each on one set of labels (a list, or
 * job_timing's JSON): `runMs`, their run time added up, where the provider bills by the second, else
 * `rounded`, each job's time rounded up and added up. GitHub times jobs in whole seconds, so the sum
 * of their run times is the sum of their billed seconds. Label sets repeat across rows: each is
 * looked up once.
 */
export function billedMsReader() {
  const bySecond = new Map<string, boolean>();
  return (
    labels: string[] | string,
    runnerGroupName: string | null,
    runMs: number,
    rounded: number,
  ) => {
    const json = typeof labels === "string" ? labels : JSON.stringify(labels);
    const id = `${json}\0${runnerGroupName ?? ""}`;
    let seconds = bySecond.get(id);
    if (seconds === undefined) {
      const runner = billedRunner(JSON.parse(json) as string[], runnerGroupName);
      seconds = runner !== null && billsBySecond(runner.provider, runner.label);
      bySecond.set(id, seconds);
    }
    return seconds ? Number(runMs) : Number(rounded) * 60_000;
  };
}

export function billedMinutesReader() {
  const read = billedMsReader();
  return (...args: Parameters<typeof read>) => read(...args) / 60_000;
}

/** The minutes a job is billed for by the minute: rounded up, at least one (BILLED_MINUTES in SQL). */
export const roundedMinutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

/** The minutes one job that ran `ms` on these labels is billed for. */
export function jobBilledMinutes(labels: string[], runnerGroupName: string | null, ms: number) {
  const runner = billedRunner(labels, runnerGroupName);
  if (!runner) return roundedMinutes(ms);
  return billedJobSeconds(runner.provider, runner.label, ms) / 60;
}
