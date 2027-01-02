// A provider's machines beside GitHub's of the same size, for its page before any job ran there.
import { BASE_BOOK, type CatalogRow } from "@relayrunner/providers";

export type Comparison = { memoryGb: number | null; githubUsd: number | null };

const GITHUB_RATES: Record<string, (n: number) => string> = {
  linux: (n) => `linux-${n}-core`,
  arm: (n) => `linux-arm-${n}-core`,
  windows: (n) => `windows-${n}-core`,
};

/** Each listed machine's memory and GitHub's price for the same size, by the machine's key. */
export function comparisons(catalog: CatalogRow[]): Map<string, Comparison> {
  return new Map(
    catalog.flatMap((row) =>
      row.runners.map((r) => {
        const rate = r.size && GITHUB_RATES[row.platform]?.(r.size.vcpus);
        return [
          `${row.name}/${r.label}`,
          {
            memoryGb: r.size?.memoryGb ?? null,
            githubUsd: rate ? BASE_BOOK.usd("github", rate, Date.now()) : null,
          },
        ] as const;
      }),
    ),
  );
}
