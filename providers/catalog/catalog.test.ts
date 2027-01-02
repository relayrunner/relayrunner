import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { BILLING_IDS, CATALOG, CATALOG_IDS } from "./index.ts";
import { ratesOf } from "./prices.ts";
import { MANIFESTS } from "./schema/schema.ts";
import { ADAPTERS } from "./adapters.ts";
import { adapterFolders, folders as providerFolders, outputs, runnerClouds } from "./generate.ts";

const here = new URL("./", import.meta.url);
const folders = providerFolders();
const read = (path: string) => readFileSync(new URL(path, here), "utf8");

const has = (id: string, file: string) => {
  try {
    read(`${id}/${file}`);
    return true;
  } catch {
    return false;
  }
};

test("every runner cloud's folder is listed in index.ts, and every listed provider has a folder", () => {
  expect([...CATALOG_IDS].sort()).toEqual(runnerClouds().sort());
});

test("every adapter.ts is listed in adapters.ts", () => {
  expect(Object.keys(ADAPTERS).sort()).toEqual(adapterFolders().sort());
});

test.each(folders)("%s is a runner cloud, has an adapter, or keeps prices only", (id) => {
  const routes = JSON.parse(read(`${id}/provider.json`)).routing !== undefined;
  expect(routes || has(id, "adapter.ts") || has(id, "prices.json")).toBe(true);
  // A runner cloud's labels and runners are what routing reads; a folder without routing has none.
  for (const file of ["runners.json", "labels.ts"]) expect(has(id, file), file).toBe(routes);
});

test("BILLING_IDS lists the providers whose provider.json has billing", () => {
  expect([...BILLING_IDS]).toEqual(CATALOG_IDS.filter((id) => CATALOG[id].provider.billing));
});

test("what generate.ts writes is up to date (pnpm --filter @relayrunner/provider-catalog generate)", () => {
  for (const [url, body] of outputs()) {
    const file = readFileSync(url, "utf8");
    if (url.pathname.endsWith(".json"))
      expect(JSON.parse(file), url.pathname).toEqual(JSON.parse(body));
    else expect(file, url.pathname).toBe(body);
  }
});

describe.each(folders)("%s", (id) => {
  test.each(Object.keys(MANIFESTS))("%s matches its schema", (file) => {
    let body: string;
    try {
      body = read(`${id}/${file}`);
    } catch {
      // plans.json may be left out for a provider that sells no plans for CI, and prices.json for
      // one with no list prices, such as RunsOn, which runs in the customer's own AWS account.
      // runners.json is only for runner clouds (checked above).
      expect(["plans.json", "prices.json", "runners.json"]).toContain(file);
      return;
    }
    const result = MANIFESTS[file as keyof typeof MANIFESTS].safeParse(JSON.parse(body));
    expect(result.error?.issues ?? []).toEqual([]);
  });

  test("provider.json names the folder", () => {
    expect(JSON.parse(read(`${id}/provider.json`)).id).toBe(id);
  });
});

const numbersIn = (quotes: readonly { text: string }[]) =>
  quotes.flatMap(({ text }) =>
    (text.replace(/(\d),(?=\d{3})/g, "$1").match(/\d+(\.\d+)?/g) ?? []).map(Number),
  );

describe.each(CATALOG_IDS)("%s", (id) => {
  const entry = CATALOG[id];

  test.runIf(entry.plans)("each limit and free amount is in one of its quotes", () => {
    for (const { name, caps = [], allowances = [] } of entry.plans!.plans) {
      for (const { of, max, higher = [], quotes } of caps)
        for (const number of [max, ...higher.map((step) => step.max)])
          if (number !== null) expect(numbersIn(quotes), `${name} ${of}`).toContain(number);
      for (const { minutes, usd, unit, quotes } of allowances) {
        if (!quotes) continue;
        const stored = minutes ?? usd!;
        // A page may give `vcpu` minutes, which are for 2 vCPUs, as vCPU-minutes or vCPU-hours.
        const ways = unit === "vcpu" ? [stored, stored * 2, stored / 30] : [stored];
        // A page may give a credit in parts: "$20 of usage on top of your free $10".
        const sums = usd
          ? quotes.map(({ text }) =>
              numbersIn([{ text: (text.match(/\$[\d,.]*\d/g) ?? []).join(" ") }]).reduce(
                (sum, number) => sum + number,
                0,
              ),
            )
          : [];
        const found = [...numbersIn(quotes), ...sums].filter((number) => ways.includes(number));
        expect(found, `${name} allowance of ${stored}`).not.toEqual([]);
      }
    }
  });

  const { prices: listed } = entry;
  test.runIf(listed)("each rate's prices in its copy are for one machine", () => {
    const { prices } = listed!;
    const keys = new Map<string, string>();
    for (const price of prices) {
      const machine = JSON.stringify([price.item, price.shape, price.tier ?? null]);
      expect(keys.get(price.rate) ?? machine, price.rate).toBe(machine);
      keys.set(price.rate, machine);
    }
  });

  const { grid = [], auto, quote } = entry.runners;
  const labels = [
    ...grid.flatMap((row) => row.runners.map((runner) => runner.label)),
    ...Object.values(auto).flatMap((sizes) => Object.values(sizes)),
    ...(quote ? [quote] : []),
  ].map((label) => label.replace("{runId}", "7"));

  test.runIf(listed)("every runner it lists, picks by size or quotes is at a rate it has", () => {
    for (const label of labels) {
      const rate = entry.labels.rate(label);
      expect(rate, label).not.toBeNull();
      expect(Object.keys(ratesOf(listed!)), label).toContain(rate!.rate);
    }
  });

  test("its labels start with one of its prefixes, or are the bare name one ends in -", () => {
    const { labelPrefixes } = entry.provider.routing;
    for (const label of labels)
      expect(
        labelPrefixes.some(
          (prefix) =>
            label.startsWith(prefix) || (prefix.endsWith("-") && label === prefix.slice(0, -1)),
        ),
        label,
      ).toBe(true);
  });
});
