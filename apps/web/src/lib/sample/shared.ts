// Helpers the sample builders share.
import {
  BASE_BOOK,
  githubMatch,
  labelForSize,
  listRate,
  type ProviderId,
} from "@relayrunner/providers";

/**
 * What a minute costs on a provider's Linux x64 runner of this size: its real list price, nothing
 * on a machine, or null when it lists none. The public demo shows no other price for a real provider
 * (docs/demo.md).
 */
export function linuxPrice(provider: string, vcpus: number): number | null {
  if (provider === "machine") return 0;
  if (provider === "github") {
    const match = githubMatch("linux", vcpus);
    return match ? BASE_BOOK.usd("github", match, Date.now()) : null;
  }
  const label = labelForSize(provider, vcpus, 0);
  return label ? listRate(BASE_BOOK, provider as ProviderId, label) : null;
}

/** A repeatable random number source from `seed`: the same seed gives the same sample. */
export function seededRandom(seed: number) {
  let x = seed;
  return () => {
    x = (x * 9301 + 49297) % 233280;
    return x / 233280;
  };
}

/**
 * Whether a `days` window can be compared with the one before: the API keeps raw job timings 62
 * days (RAW_RETENTION_DAYS). The sample reports have no API, so they work it out here.
 */
export const hasTrend = (days: number) => days * 2 <= 62;
