import { readdirSync, readFileSync, statSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { CATALOG, CATALOG_IDS } from "./index.ts";
import { MANIFESTS } from "./schema/schema.ts";
import { jsonSchema } from "./schema/write.ts";

const here = new URL("./", import.meta.url);
const folders = readdirSync(here).filter(
  (name) =>
    !["schema", "node_modules"].includes(name) && statSync(new URL(name, here)).isDirectory(),
);
const read = (path: string) => readFileSync(new URL(path, here), "utf8");

test("every provider folder is listed in index.ts, and every listed provider has a folder", () => {
  expect([...CATALOG_IDS].sort()).toEqual(folders.sort());
});

test("the JSON Schemas match schema.ts (pnpm --filter @relayrunner/provider-catalog schemas)", () => {
  for (const [file, schema] of Object.entries(MANIFESTS))
    expect(JSON.parse(read(`schema/${file}`)), file).toEqual(JSON.parse(jsonSchema(schema)));
});

describe.each(folders)("%s", (id) => {
  test.each(Object.keys(MANIFESTS))("%s matches its schema", (file) => {
    let body: string;
    try {
      body = read(`${id}/${file}`);
    } catch {
      // Only plans.json may be left out, for a provider that sells no plans for CI.
      expect(file).toBe("plans.json");
      return;
    }
    const result = MANIFESTS[file as keyof typeof MANIFESTS].safeParse(JSON.parse(body));
    expect(result.error?.issues ?? []).toEqual([]);
  });

  test("provider.json names the folder", () => {
    expect(JSON.parse(read(`${id}/provider.json`)).id).toBe(id);
  });

  const entry = CATALOG[id as keyof typeof CATALOG];

  test("every rate has a price, and every price a rate", () => {
    const { rates, prices } = entry.prices;
    expect(new Set(prices.map((price) => price.rate))).toEqual(new Set(Object.keys(rates)));
    for (const price of prices)
      if (price.forVcpus) expect(rates[price.rate], price.rate).toBe("vcpu");
  });

  test("every runner it lists, picks by size or quotes is at a rate it has", () => {
    const { grid, auto, quote } = entry.runners;
    const labels = [
      ...grid.flatMap((row) => row.runners.map((runner) => runner.label)),
      ...Object.values(auto).flatMap((sizes) => Object.values(sizes)),
      ...(quote ? [quote] : []),
    ];
    for (const label of labels) {
      const rate = entry.labels.rate(label);
      expect(rate, label).not.toBeNull();
      expect(Object.keys(entry.prices.rates), label).toContain(rate!.rate);
    }
  });

  test("its labels start with one of its prefixes", () => {
    const { labelPrefixes } = entry.provider.routing;
    const labels = entry.runners.grid.flatMap((row) => row.runners.map((runner) => runner.label));
    for (const label of labels)
      expect(
        labelPrefixes.some((prefix) => label.startsWith(prefix)),
        label,
      ).toBe(true);
  });
});
