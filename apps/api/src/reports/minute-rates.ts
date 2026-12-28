// What a job's minutes cost on what ran it, at the prices of the moment it ran.
import type { Environment } from "@relayrunner/api-types";
import {
  ADDED_RATE,
  isProviderId,
  listRate,
  type PriceBook,
  providerOfEnvironment,
} from "@relayrunner/providers";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { environmentFor } from "./environments.ts";
import {
  classRate,
  freeInPublicRepos,
  largerRunnerRate,
  rateFor,
  runnerClass,
} from "./runner-rates.ts";

/**
 * What a minute cost on a runner type at `at`, in a private repo: GitHub's standard runners by the
 * Usage report's rates, the services by their list prices. Null when unknown, such as a larger
 * runner.
 */
export function perMinuteOf(
  book: PriceBook,
  provider: string,
  env: Environment,
  labels: string[],
  runnerGroupName: string | null,
  at: number,
) {
  // Providers operators added have one price a minute for any runner (admin Prices).
  if (!isProviderId(provider)) return book.usd(provider, ADDED_RATE, at);
  if (provider !== "github") return listRate(book, provider, env.label, at);
  const larger = largerRunnerRate(labels);
  if (larger) return book.usd("github", larger, at);
  const cls = runnerClass(labels, runnerGroupName);
  return cls === "other" || cls === "self-hosted" ? null : classRate(book, cls, at);
}

/**
 * What a minute of one job cost: nothing on machines and self-hosted runners, or on GitHub's
 * standard runners in a public repo; otherwise as perMinuteOf. Null when unknown.
 */
export function jobPerMinute(
  book: PriceBook,
  provider: string,
  env: Environment,
  labels: string[],
  runnerGroupName: string | null,
  at: number,
  isPublic: boolean,
) {
  if (provider === "machine") return 0;
  if (provider === "github" && isPublic && freeInPublicRepos(labels, runnerGroupName)) return 0;
  if (provider === "other") return null;
  return perMinuteOf(book, provider, env, labels, runnerGroupName, at);
}

/**
 * What a minute of a job on these labels cost in a repo: a provider's runners at their list
 * price, GitHub's at its rates (standard runners free in public repos), self-hosted runners free.
 * A runner nothing prices (an unknown label) falls back to rateFor's ubuntu-latest floor.
 */
export function minuteRate(
  book: PriceBook,
  labels: string[],
  runnerGroupName: string | null,
  isPrivate: boolean | null | undefined,
  at: number,
) {
  const env = environmentFor(labels, runnerGroupName, null);
  const provider = providerOfEnvironment(env.key, isCatalogProvider);
  return (
    jobPerMinute(book, provider, env, labels, runnerGroupName, at, isPrivate === false) ??
    rateFor(book, runnerClass(labels, runnerGroupName), isPrivate, at)
  );
}
