// The provider's price file, version 2: the `api` block and the prices RelayRunner can route.
import {
  DAY,
  DECIMAL,
  FINAL_WITHIN_CEILING_SECONDS,
  FINAL_WITHIN_DEFAULT_SECONDS,
  ROUTED_INCREMENT_SECONDS,
  ROUTED_ITEMS,
  ROUTED_MINIMUM_SECONDS,
  UNIT_SECONDS,
  UNITS,
} from "./contract.ts";
import { isObject } from "./client.ts";

export interface ApiFacts {
  specVersion: string;
  finalWithinSeconds: number;
  maxRuntimeSeconds: number | null;
}

export interface ListedPrice {
  /** Its key, from its item, shape and tier, such as linux-x64-4cpu-16gib (see priceKey). */
  key: string;
  item: string;
  unit: string;
  priceUsd: string;
  shape: { os: string; arch: string; images?: string[]; cpus?: number; memory_gib?: number };
  minimumSeconds: number;
  incrementSeconds: number;
  /** Its tier, or null for a standard machine. RelayRunner leases standard machines only. */
  tier: string | null;
}

const ROW_KEYS = new Set([
  "item",
  "basis",
  "unit",
  "price_usd",
  "shape",
  "minimum_seconds",
  "increment_seconds",
  "included",
  "scope",
  "from",
  "labels",
  "tier",
]);
const SHAPE_KEYS = new Set(["os", "arch", "images", "cpus", "memory_gib"]);

/**
 * A listed price's key: its item (left out for a machine), shape and tier, as RelayRunner names it, such as
 * linux-x64-4cpu-16gib or linux-x64-4cpu-16gib-flex.
 */
export function priceKey(
  item: string,
  shape: Record<string, unknown>,
  tier: string | null,
): string {
  const part = (value: unknown, unit: string) =>
    typeof value === "number" ? [`${value}${unit}`] : [];
  return [
    ...(item === "machine" ? [] : [item]),
    typeof shape.os === "string" ? shape.os : "any",
    typeof shape.arch === "string" ? shape.arch : "any",
    ...part(shape.cpus, "cpu"),
    ...part(shape.memory_gib, "gib"),
    ...(tier ? [tier] : []),
  ].join("-");
}

/** Problems with the `api` block, and its facts read with defaults. */
export function readApi(file: Record<string, unknown>): {
  facts: ApiFacts | null;
  problems: string[];
  notes: string[];
} {
  const problems: string[] = [];
  const notes: string[] = [];
  if (!isObject(file.api)) return { facts: null, problems: ["no `api` object at the root"], notes };
  const api = file.api;
  const spec = api.spec_version;
  if (typeof spec !== "string" || !/^1\.\d+$/.test(spec))
    problems.push(`spec_version is ${JSON.stringify(spec)}, expected "1.<minor>"`);
  const within = api.usage_final_within_seconds;
  let finalWithin = FINAL_WITHIN_DEFAULT_SECONDS;
  if (within === undefined)
    notes.push(`no usage_final_within_seconds, so ${FINAL_WITHIN_DEFAULT_SECONDS} s applies`);
  else if (!Number.isSafeInteger(within) || (within as number) <= 0)
    problems.push("usage_final_within_seconds must be a whole number of seconds above 0");
  else if ((within as number) > FINAL_WITHIN_CEILING_SECONDS)
    problems.push(
      `usage_final_within_seconds is ${within}, above the ${FINAL_WITHIN_CEILING_SECONDS} s ceiling`,
    );
  else finalWithin = within as number;
  const maxRuntime = api.max_runtime_seconds;
  if (
    maxRuntime !== undefined &&
    (!Number.isSafeInteger(maxRuntime) || (maxRuntime as number) <= 0)
  )
    problems.push("max_runtime_seconds must be a whole number of seconds above 0");
  return {
    facts:
      problems.length === 0
        ? {
            specVersion: spec as string,
            finalWithinSeconds: finalWithin,
            maxRuntimeSeconds: (maxRuntime as number | undefined) ?? null,
          }
        : null,
    problems,
    notes,
  };
}

/** Each price's format problems (a broken price) and why a well-formed price isn't routed. */
export function readPrices(prices: unknown[]): {
  listed: ListedPrice[];
  broken: string[];
  unrouted: string[];
} {
  const listed: ListedPrice[] = [];
  const broken: string[] = [];
  const unrouted: string[] = [];
  const seen = new Set<string>();
  prices.forEach((entry, i) => {
    if (!isObject(entry)) return broken.push(`prices[${i}]: not an object`);
    const { labels, tier } = entry;
    const where = isObject(entry.shape)
      ? `${priceKey(String(entry.item), entry.shape, typeof tier === "string" ? tier : null)}`
      : `prices[${i}]`;
    const extra = Object.keys(entry).filter((key) => !ROW_KEYS.has(key));
    // An unknown field drops the price alone; RelayRunner reads the rest of the file.
    if (extra.length)
      return unrouted.push(`${where}: unknown field ${extra.map((k) => `"${k}"`).join(", ")}`);
    const { item, basis, unit, price_usd: usd, shape, scope, included, from } = entry;
    // Left out, a price bills per second with no minimum.
    const minimum = entry.minimum_seconds ?? 0;
    const increment = entry.increment_seconds ?? 1;
    const problems: string[] = [];
    if (typeof item !== "string" || !item) problems.push("item must be a string");
    if (basis !== "fixed" && basis !== "allocated")
      problems.push(`basis ${JSON.stringify(basis)} isn't fixed or allocated`);
    if (typeof unit !== "string" || !UNITS.includes(unit))
      problems.push(`unit ${JSON.stringify(unit)} isn't a v1 unit`);
    if (typeof usd !== "string" || !DECIMAL.test(usd))
      problems.push('price_usd must be a decimal string, like "0.0012"');
    if (!isObject(shape) || typeof shape.os !== "string" || typeof shape.arch !== "string")
      problems.push("shape needs os and arch");
    else if (Object.keys(shape).some((key) => !SHAPE_KEYS.has(key)))
      problems.push("shape has a field other than os, arch, images, cpus, memory_gib");
    if (!Number.isSafeInteger(minimum) || (minimum as number) < 0)
      problems.push("minimum_seconds must be a whole number ≥ 0");
    if (!Number.isSafeInteger(increment) || (increment as number) < 1)
      problems.push("increment_seconds must be a whole number ≥ 1");
    if (scope !== undefined && scope !== "lease" && scope !== "customer")
      problems.push(`scope ${JSON.stringify(scope)} isn't lease or customer`);
    if (
      labels !== undefined &&
      (!Array.isArray(labels) || labels.some((label) => typeof label !== "string" || !label))
    )
      problems.push("labels must be a list of non-empty strings");
    if (tier !== undefined && (typeof tier !== "string" || !tier))
      problems.push("tier must be a non-empty string");
    if (from !== undefined && (typeof from !== "string" || !DAY.test(from)))
      problems.push('from must be a day, like "2026-12-01"');
    const key = `${where} ${String(from ?? "")}`;
    if (seen.has(key)) problems.push("listed twice for the same day");
    seen.add(key);
    for (const label of Array.isArray(labels) ? labels : []) {
      if (seen.has(`label ${label} ${String(from ?? "")}`))
        problems.push(`label ${label} is on another price for the same day`);
      seen.add(`label ${label} ${String(from ?? "")}`);
    }
    if (problems.length) return broken.push(`${where}: ${problems.join("; ")}`);

    const why: string[] = [];
    const units = ROUTED_ITEMS[item as string];
    if (!units) why.push(`item ${item} isn't routed in v1`);
    else if (!units.includes(unit as string)) why.push(`unit ${unit} doesn't price ${item}`);
    if (scope === "customer") why.push("scope customer isn't routed in v1");
    if (included !== undefined || Number(usd) === 0)
      why.push("included or free usage isn't routed");
    if ((minimum as number) > ROUTED_MINIMUM_SECONDS)
      why.push(`minimum_seconds ${minimum} is above ${ROUTED_MINIMUM_SECONDS}`);
    if ((increment as number) > ROUTED_INCREMENT_SECONDS)
      why.push(`increment_seconds ${increment} is above ${ROUTED_INCREMENT_SECONDS}`);
    if (why.length) return unrouted.push(`${where}: ${why.join("; ")}`);
    listed.push({
      key: where,
      item: item as string,
      unit: unit as string,
      priceUsd: usd as string,
      shape: shape as ListedPrice["shape"],
      minimumSeconds: minimum as number,
      incrementSeconds: increment as number,
      tier: (tier as string | undefined) ?? null,
    });
  });
  return { listed, broken, unrouted };
}

/**
 * The price the run starts its leases at: the one named `key` when given, else the cheapest standard
 * machine price (or cpu price), as RelayRunner leases a tiered price by label alone.
 */
export function pickPrice(listed: ListedPrice[], key?: string): ListedPrice | null {
  if (key) return listed.find((price) => price.key === key) ?? null;
  const perSecond = (price: ListedPrice) =>
    Number(price.priceUsd) / (UNIT_SECONDS[price.unit] ?? 1);
  const machines = listed.filter((price) => price.item === "machine" && price.tier === null);
  const pool = machines.length ? machines : listed;
  return [...pool].sort((a, b) => perSecond(a) - perSecond(b))[0] ?? null;
}
