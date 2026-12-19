// A guard for moving providers out of code and into their manifests in providers/catalog: every
// table this package exports, and what it answers for a set of labels, must come out the same as
// before the move. Delete this test, and its snapshot, once every provider has moved.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  APP_SLUG_PATTERNS,
  BASE_PRICES,
  BILLING_PROVIDERS,
  HOSTED_PROVIDER_IDS,
  LABEL_PREFIXES,
  PLANS,
  PRICE_SOURCES,
  PROVIDER_IDS,
  PROVIDERS,
  RATES,
  SHAPE_PLATFORM_NAMES,
  SKIPS_PERSONAL_ACCOUNTS,
  SKIPS_PUBLIC_REPOS,
  type ShapePlatform,
  BASE_BOOK,
  labelForShape,
  listRate,
  runnerCatalog,
  runnerPlatform,
  runnerSize,
  sellsPlatform,
  twoVcpuMinute,
  hostedProviderOf,
  providersOfAppSlugs,
  RUNNER_CLOUD_IDS,
} from "./index.ts";
import { BASE_CATALOG } from "./catalog.ts";
import { labelRate } from "./prices.ts";
import { CATALOG_PROVIDERS } from "./runner-catalog.ts";
import { RUNNER_TABLE_ROWS, entryPlan } from "./runner-table.ts";

const AT = [Date.parse("2026-11-25T12:00:00Z"), Date.parse("2026-12-18T12:00:00Z")];

// Labels runnerCatalog doesn't list but jobs use: other images, bare names, sizes past the grid.
const EXTRA_LABELS = [
  "blacksmith-4vcpu-ubuntu-2204",
  "blacksmith-64vcpu-ubuntu-2404",
  "blacksmith-6vcpu-macos-15",
  "blacksmith-ubuntu",
  "blacksmith-2vcpu-windows-2025-arm",
  "groundbox",
  "groundbox-flex",
  "groundbox-windows",
  "groundbox-arm",
  "groundbox-4vcpu",
  "groundbox-4vcpu-ubuntu-2604",
  "groundbox-8vcpu-ubuntu-2404-arm",
  "groundbox-32vcpu-arm",
  "groundbox-flex-32vcpu",
  "groundbox-flex-8vcpu-ubuntu-2404",
  "groundbox-windows-32vcpu",
  "groundbox-macos",
  "groundbox-macos-6vcpu",
  "groundbox-auto-big",
];

// Records and lists whose order nothing reads, put in one order so the move can build them in
// PROVIDER_IDS order.
const order = (id: string) => (PROVIDER_IDS as readonly string[]).indexOf(id);
const byId = <T>(record: Record<string, T>) =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => order(a) - order(b)));

function snapshot() {
  const platforms = Object.keys(SHAPE_PLATFORM_NAMES) as ShapePlatform[];
  const labels = new Set(EXTRA_LABELS);
  for (const id of CATALOG_PROVIDERS)
    for (const row of runnerCatalog(BASE_BOOK, id, AT[1]))
      for (const runner of row.runners) labels.add(runner.label);
  const shapes = PROVIDER_IDS.flatMap((id) =>
    platforms.flatMap((platform) =>
      [1, 2, 3, 4, 6, 8, 12, 16, 32, 64].flatMap((vcpus) =>
        [false, true].map((publicRepo) => {
          const label = labelForShape(id, platform, vcpus, { runId: 7, publicRepo });
          if (label) labels.add(label);
          return [id, platform, vcpus, publicRepo, label];
        }),
      ),
    ),
  );
  const provider = (label: string) => hostedProviderOf(label);
  return {
    PROVIDER_IDS,
    PROVIDERS,
    BASE_CATALOG,
    HOSTED_PROVIDER_IDS,
    LABEL_PREFIXES,
    APP_SLUG_PATTERNS: Object.fromEntries(
      Object.entries(APP_SLUG_PATTERNS).map(([id, re]) => [id, re.source]),
    ),
    SKIPS_PUBLIC_REPOS,
    SKIPS_PERSONAL_ACCOUNTS,
    appSlugs: providersOfAppSlugs(["blacksmith-sh", "groundbox-ci", "tenki-runners"]),
    RATES: byId(RATES),
    BASE_PRICES: BASE_PRICES.map((row, i) => ({ row, i }))
      .sort((a, b) => order(a.row.provider) - order(b.row.provider) || a.i - b.i)
      .map(({ row }) => row),
    PLANS,
    RUNNER_CLOUD_IDS,
    PRICE_SOURCES: PRICE_SOURCES.map(({ provider, url, page, fromProvider }) => ({
      provider,
      url,
      page,
      fromProvider,
    })),
    BILLING_PROVIDERS: JSON.parse(
      JSON.stringify(BILLING_PROVIDERS, (_, v) => (v instanceof RegExp ? v.source : v)),
    ),
    sells: PROVIDER_IDS.map((id) => [id, platforms.filter((p) => sellsPlatform(id, p))]),
    shapes,
    twoVcpu: PROVIDER_IDS.map((id) => [id, twoVcpuMinute(id)]),
    catalogs: AT.map((at) =>
      [...CATALOG_PROVIDERS]
        .sort((a, b) => order(a) - order(b))
        .map((id) => [id, runnerCatalog(BASE_BOOK, id, at)]),
    ),
    table: RUNNER_TABLE_ROWS,
    entryPlans: PROVIDER_IDS.map((id) => [id, entryPlan(id)]),
    labels: [...labels].sort().map((label) => {
      const id = provider(label) ?? "github";
      return {
        label,
        id,
        rate: labelRate(id, label),
        size: runnerSize(id, label),
        platform: runnerPlatform(id, label),
        usd: AT.map((at) => listRate(BASE_BOOK, id, label, at)),
      };
    }),
  };
}

// Written on main before the move, with JSON.stringify(snapshot()); the formatter has since
// reflowed it, so it's compared as JSON, keys in order.
const BEFORE = JSON.parse(
  readFileSync(new URL("./__snapshots__/catalog-move.json", import.meta.url), "utf8"),
);

test("moving providers to the catalog changes nothing this package exports", () => {
  const after = JSON.parse(JSON.stringify(snapshot()));
  expect(after).toEqual(BEFORE);
  expect(JSON.stringify(after)).toBe(JSON.stringify(BEFORE));
});
