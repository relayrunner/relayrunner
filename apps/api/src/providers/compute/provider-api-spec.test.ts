import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parsePriceFile, priceFileApi, listedPrices } from "@relayrunner/providers";
import { describe, expect, it } from "vitest";
import { finalUsage } from "../../receipts.ts";
import type { SandboxSpec } from "../../sandboxes/adapter.ts";
import type { Usage as RunnerUsage } from "@relayrunner/provider-adapter";
import { apiError, leaseBody, startAnswer } from "@relayrunner/provider-adapter/provider-api";
import { leaseFor, newRequestId } from "./provider-api.ts";

// The machine-readable spec we hand providers lives in providers/api, and the site publishes it at
// /schemas/. These tests keep it honest: what our client sends must match it, and what it shows a
// provider answering must parse here.
const contract = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../../../providers/api/${name}`, import.meta.url), "utf8"),
  );
const openapi = contract("provider-api-v1.openapi.json");
const prices = contract("runner-prices.json");

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ ...openapi, $id: "openapi" });
const validator = (name: string) => ajv.getSchema(`openapi#/components/schemas/${name}`)!;
const valid = (name: string, value: unknown) => {
  const check = validator(name);
  const ok = check(value);
  return ok ? null : ajv.errorsText(check.errors);
};
const checkPrices = ajv.compile(prices);

type Content = { schema?: { $ref?: string }; example?: unknown };
type Operation = { responses?: Record<string, { content?: Record<string, Content> }> };
/** Every example in the spec's responses, with the component it claims to be. */
function examples() {
  const found: { where: string; schema: string; example: unknown }[] = [];
  for (const [path, ops] of Object.entries(
    openapi.paths as Record<string, Record<string, Operation>>,
  ))
    for (const [method, op] of Object.entries(ops))
      for (const [status, response] of Object.entries(op.responses ?? {}))
        for (const content of Object.values(response.content ?? {}))
          if (content.example !== undefined && content.schema?.$ref)
            found.push({
              where: `${method.toUpperCase()} ${path} ${status}`,
              schema: content.schema.$ref.split("/").pop()!,
              example: content.example,
            });
  return found;
}
const example = (where: string) => examples().find((e) => e.where === where)!.example;

const spec: SandboxSpec = {
  jitConfig: "jit-secret",
  cpus: 4,
  memoryMiB: 8192,
  timeoutMs: 60 * 60_000,
  docker: false,
  cache: null,
  workspaceId: "ws_1",
  jobId: 7,
  repo: "acme/api",
  runId: 99,
  runAttempt: 2,
  runnerName: "relayrunner-mock-abc",
};

describe("Provider API v1 OpenAPI file", () => {
  it("compiles as OpenAPI 3.1 with the four endpoints", () => {
    expect(openapi.openapi).toMatch(/^3\.1\./);
    expect(Object.keys(openapi.paths).sort()).toEqual([
      "/runners",
      "/runners/{lease_id}",
      "/runners/{lease_id}/usage",
    ]);
    expect(Object.keys(openapi.paths["/runners/{lease_id}"]).sort()).toEqual(
      expect.arrayContaining(["delete", "get"]),
    );
  });

  it("matches the start body our client really sends", () => {
    const body = leaseBody(leaseFor(spec, newRequestId(), "cus-7f2a9c41d0b3e8a51c6f0d92"));
    expect(valid("StartRequest", body)).toBeNull();
    // And a body with a field the spec doesn't name is refused, as providers are told to.
    expect(valid("StartRequest", { ...body, billing: {} })).not.toBeNull();
  });

  it("has examples that fit their own schemas", () => {
    const all = examples();
    expect(all.length).toBeGreaterThanOrEqual(4);
    for (const { where, schema, example } of all) expect(valid(schema, example), where).toBeNull();
    for (const [name, schema] of Object.entries(
      openapi.components.schemas as Record<string, { example?: unknown }>,
    ))
      if (schema.example !== undefined) expect(valid(name, schema.example), name).toBeNull();
  });

  it("shows answers our client reads the way the guide says", () => {
    const accepted = startAnswer(202, example("POST /runners 202"));
    expect(accepted).toMatchObject({ ok: true, providerRef: "vm-8812" });

    const usage = finalUsage(example("GET /runners/{lease_id}/usage 200") as RunnerUsage);
    expect(usage).toMatchObject({ quantity: "384", ignored: 0 });

    expect(apiError(503, example("POST /runners 503"))).toEqual({
      code: "unavailable",
      outcome: "failed",
      detailCode: "capacity",
      retryAfterSeconds: 30,
    });
  });
});

describe("runner price file schema", () => {
  const v1 = {
    $schema: prices.$id,
    version: 1,
    prices: [{ rate: "linux", per: "vcpu", usd_per_minute: "0.002", from: "2026-12-01" }],
  };
  // Shaped like the mock provider's file.
  const v2 = {
    $schema: prices.$id,
    version: 2,
    api: { spec_version: "1.0", usage_final_within_seconds: 60, max_runtime_seconds: 21600 },
    prices: [
      {
        item: "machine",
        basis: "fixed",
        unit: "machine_minute",
        price_usd: "0.0036",
        shape: {
          os: "linux",
          arch: "x64",
          images: ["ubuntu-24.04"],
          cpus: 2,
          memory_gib: 8,
        },
        minimum_seconds: 60,
        increment_seconds: 1,
      },
    ],
  };

  it("accepts the files we parse, in both versions", () => {
    // A version 1 file names the provider's known rates, so it's read as one we list. A version 2
    // file prices Provider API leases on its own.
    for (const file of [v1, v2])
      expect(checkPrices(file), ajv.errorsText(checkPrices.errors)).toBe(true);
    expect(parsePriceFile("blacksmith", JSON.stringify(v1)).length).toBeGreaterThan(0);
    expect(listedPrices(JSON.stringify(v2))).toHaveLength(1);
    expect(priceFileApi(JSON.stringify(v2))).toMatchObject({
      specVersion: "1.0",
      finalWithinSeconds: 60,
    });
  });

  it("accepts the example files providers copy", () => {
    const v1Example = contract("examples/runner-prices.v1.json");
    const v2Example = contract("examples/runner-prices.v2.json");
    for (const file of [v1Example, v2Example])
      expect(checkPrices(file), ajv.errorsText(checkPrices.errors)).toBe(true);
    expect(priceFileApi(JSON.stringify(v2Example))).toMatchObject({ specVersion: "1.0" });
  });

  it("accepts a label provider's file: rows with labels and a tier, no api block", () => {
    const row = { ...v2.prices[0], labels: ["blacksmith-2vcpu-ubuntu-2404"] };
    const flex = { ...row, labels: ["blacksmith-flex-2vcpu"], tier: "flex" };
    const file = { version: 2, prices: [row, flex] };
    expect(checkPrices(file), ajv.errorsText(checkPrices.errors)).toBe(true);
    expect(checkPrices({ version: 2, prices: [{ ...row, labels: "x" }] })).toBe(false);
    // Rows have no id of their own: a shape and tier name a row.
    expect(checkPrices({ version: 2, prices: [{ ...row, rate: "bs-2" }] })).toBe(false);
    expect(listedPrices(JSON.stringify(file))?.map((p) => [p.key, p.labels])).toEqual([
      ["linux-x64-2cpu-8gib", row.labels],
      ["linux-x64-2cpu-8gib-flex", flex.labels],
    ]);
  });

  it("refuses what the parser refuses for the whole file", () => {
    const bad = [
      { ...v1, version: 3 },
      { ...v1, currency: "USD" },
      { ...v1, prices: [] },
      { ...v1, prices: [{ ...v1.prices[0], usd_per_minute: 0.002 }] },
      { ...v2, api: { spec_version: "2.0" } },
      { ...v2, api: { spec_version: "1.0", usage_final_within_seconds: 90_000 } },
      { ...v2, prices: [{ ...v2.prices[0], price_usd: 0.0036 }] },
    ];
    for (const file of bad) expect(checkPrices(file), JSON.stringify(file)).toBe(false);
  });
});
