// The minutes a runner's jobs are billed for. Most services bill like GitHub, each job rounded up to
// a whole minute, which is what BILLED_MINUTES sums in SQL. Some bill by the second
// (`billedBySecond` in provider.json), and for those a report uses the jobs' run time instead.
import {
  billsBySecond,
  isProviderId,
  labelOfEnvironment,
  providerOfEnvironment,
} from "@relayrunner/providers";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { environmentFor } from "./environments.ts";

/** Whether the runner these labels name is billed by the second. Never GitHub's or a machine. */
function runnerBillsBySecond(labels: string[], runnerGroupName: string | null) {
  const { key } = environmentFor(labels, runnerGroupName, null);
  const provider = providerOfEnvironment(key, isCatalogProvider);
  return isProviderId(provider) && billsBySecond(provider, labelOfEnvironment(key));
}

/**
 * The minutes billed for jobs that ran on one set of labels: `runMs`, their run time added up, where
 * the provider bills by the second, else `rounded`, each job's time rounded up and added up. GitHub
 * times jobs in whole seconds, so the sum of their run times is the sum of their billed seconds.
 */
export function billedMinutesOn(
  labels: string[],
  runnerGroupName: string | null,
  { runMs, rounded }: { runMs: number; rounded: number },
) {
  return runnerBillsBySecond(labels, runnerGroupName) ? runMs / 60_000 : rounded;
}

/** The minutes one job that ran `ms` on these labels is billed for. */
export const jobBilledMinutes = (labels: string[], runnerGroupName: string | null, ms: number) =>
  billedMinutesOn(labels, runnerGroupName, {
    runMs: ms,
    rounded: Math.max(1, Math.ceil(ms / 60_000)),
  });
