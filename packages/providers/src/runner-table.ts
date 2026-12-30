// The hosted runners table that the site's /integrations page and the dashboard's Providers page
// both show: each runner cloud's list price for one runner, by platform and size, with its
// cheapest plan for real CI. Runners come from runner-catalog.ts and plans from plans.ts.
import { CATALOG, CATALOG_IDS, isCatalogId } from "@relayrunner/provider-catalog";
import type { CatalogProvider } from "./catalog.ts";
import { type ProviderId, PROVIDERS } from "./index.ts";
import { providerPlans, startsAt } from "./plans.ts";
import { BASE_BOOK } from "./prices.ts";
import { CATALOG_PROVIDERS, runnerCatalog } from "./runner-catalog.ts";

export const TABLE_PLATFORMS = [
  { id: "linux", label: "Linux x64" },
  { id: "arm", label: "Linux Arm" },
  { id: "windows", label: "Windows" },
  { id: "macos", label: "macOS" },
] as const;
export type TablePlatform = (typeof TABLE_PLATFORMS)[number]["id"];

/** The sizes the table offers, in vCPUs. macOS runners come in one size each, so it has none. */
export const TABLE_SIZES = [2, 4, 8, 16] as const;
export type TableSize = (typeof TABLE_SIZES)[number];

/**
 * A provider's cheapest plan for real CI, trials and one-machine free tiers left out: its price,
 * what that price includes, its free trial, and what you get without paying anything.
 */
export function entryPlan(id: ProviderId) {
  const plans = providerPlans(id);
  if (!plans) return null;
  const plan = plans.plans.find((each) => !each.trial) ?? plans.plans[0]!;
  return {
    // GitHub's minutes come with a GitHub plan; you don't buy one for CI.
    plan: id === "github" ? "With your GitHub plan" : startsAt(plans),
    // A paid plan's allowance, without "a month" since its price already says /mo.
    includes: plan.feeUsd ? plan.included.replace(/ a month$/, "") : null,
    trial: plans.trialDays ? `${plans.trialDays}-day free trial` : null,
    free: plans.free ?? "None",
  };
}

export interface RunnerCell {
  label: string;
  vcpus: number;
  usd: number;
}

export interface RunnerTableRow {
  id: ProviderId;
  name: string;
  /** The cheapest plan for real CI and what it includes: "$20/mo · 2,000 min", "Pay as you go". */
  plan: string;
  /** Its free trial, such as "7-day free trial". */
  trial: string | null;
  /** What you get without paying anything, recurring or once, or "None". */
  free: string;
  /** The runner and its price for each platform and size, keyed `linux-2`, `macos`. */
  cells: Record<string, RunnerCell>;
}

/** The key a row's cell for one platform and size goes by. */
export const cellKey = (platform: TablePlatform, vcpus: TableSize) =>
  platform === "macos" ? "macos" : `${platform}-${vcpus}`;

// Each cell is the provider's catalog runner of that size on its main line for the platform, so a
// runner added to the catalog shows here too.
function tableRow(id: ProviderId): RunnerTableRow {
  const catalog = runnerCatalog(BASE_BOOK, id);
  const cells: RunnerTableRow["cells"] = {};
  for (const { id: platform } of TABLE_PLATFORMS) {
    const lines = catalog.filter((row) => row.platform === platform);
    const main = lines.filter((row) => row.variant === null);
    // A provider can name every line it sells, as Quiet Robot does. Then its first one shows.
    const runners = (main.length > 0 ? main : lines.slice(0, 1))
      .flatMap((row) => row.runners)
      .filter((runner) => !runner.larger && runner.usd && runner.size);
    // The macOS runner a row shows, where it isn't the first one the catalog lists. Null leaves
    // macOS out.
    const pick = isCatalogId(id) ? CATALOG[id].runners.table?.macos : undefined;
    const chosen =
      platform === "macos"
        ? [
            [
              "macos",
              pick === undefined ? runners[0] : runners.find((r) => r.label === pick),
            ] as const,
          ]
        : TABLE_SIZES.map(
            (size) =>
              [cellKey(platform, size), runners.find((r) => r.size!.vcpus === size)] as const,
          );
    for (const [key, runner] of chosen)
      if (runner)
        cells[key] = {
          label: runner.name ?? runner.label,
          vcpus: runner.size!.vcpus,
          usd: runner.usd!,
        };
  }
  const entry = entryPlan(id);
  return {
    id,
    name: PROVIDERS[id].name,
    plan: entry ? [entry.plan, entry.includes].filter(Boolean).join(" · ") : "—",
    trial: entry?.trial ?? null,
    free: entry?.free ?? "—",
    cells,
  };
}

/** Every priced provider, by name. */
export const RUNNER_TABLE_ROWS: RunnerTableRow[] = CATALOG_PROVIDERS.map(tableRow).sort((a, b) =>
  a.name.localeCompare(b.name),
);

/** Providers the table can't price per runner, and why. */
export const UNPRICED_TABLE_ROWS: { id: ProviderId; why: string }[] = CATALOG_IDS.flatMap((id) => {
  const why = CATALOG[id].runners.table?.unpriced;
  return why ? [{ id, why }] : [];
});

const TABLED: ReadonlySet<string> = new Set([
  ...RUNNER_TABLE_ROWS.filter((row) => Object.keys(row.cells).length > 0).map((row) => row.id),
  ...UNPRICED_TABLE_ROWS.map((row) => row.id),
  // The dashboard adds Modal's row itself, behind its flag.
  "modal",
]);

/** The Hidden providers neither list above shows, for operators testing them. */
export const hiddenRows = (
  providers: readonly Pick<CatalogProvider, "id" | "status">[],
): { id: string; why: string }[] =>
  providers
    .filter(({ id, status }) => status === "hidden" && !TABLED.has(id))
    .map(({ id }) => ({ id, why: "No runner prices" }));

/** "$0.004", "$0.0003": a minute's price without trailing zeros. */
export const minuteText = (usd: number) => `$${Number(usd.toFixed(5))}`;

/** "$0.24": an hour's price, to the cent. */
export const hourText = (usd: number) => `$${(usd * 60).toFixed(2)}`;

/** The rows with a runner for a platform and size, by name or by that runner's price. */
export function rowsFor(
  rows: readonly RunnerTableRow[],
  platform: TablePlatform,
  size: TableSize,
  sort: "name" | "price",
): { row: RunnerTableRow; cell: RunnerCell }[] {
  const key = cellKey(platform, size);
  const shown = rows.flatMap((row) => {
    const cell = row.cells[key];
    return cell ? [{ row, cell }] : [];
  });
  return sort === "price" ? shown.sort((a, b) => a.cell.usd - b.cell.usd) : shown;
}
