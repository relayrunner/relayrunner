// Usage rules: the shape of every read, quantities that never go down, finality within the
// provider's stated window, and quantities inside the billable bound.
import { isObject, describe } from "./client.ts";
import {
  billableBound,
  DECIMAL,
  FINAL_WITHIN_DEFAULT_SECONDS,
  RFC3339,
  UNIT_SECONDS,
  UNITS,
  USAGE_STATUSES,
} from "./contract.ts";
import type { ApiFacts, Row } from "./prices.ts";
import { fail, warn } from "./report.ts";
import type { Context } from "./context.ts";

export interface RateLine {
  item: string;
  rate: string;
  allocated: string;
}

interface UsageLine {
  item: string;
  rate: string;
  quantity: string;
  unit: string;
  start: string;
  end: string;
}

/** Problems with one usage body. */
export function usageProblems(body: unknown, leaseId: string, rates: RateLine[]): string[] {
  if (!isObject(body)) return ["not a JSON object"];
  const problems: string[] = [];
  if (body.lease_id !== leaseId) problems.push("lease_id isn't this lease");
  if (!USAGE_STATUSES.includes(body.status as string))
    problems.push(`status ${JSON.stringify(body.status)} isn't accruing or final`);
  if (!RFC3339.test(String(body.as_of))) problems.push("as_of isn't an RFC 3339 UTC time");
  if (!Array.isArray(body.lines)) return [...problems, "lines must be a list"];
  body.lines.forEach((line, i) => {
    if (!isObject(line)) return problems.push(`lines[${i}] isn't an object`);
    if (!rates.some((r) => r.item === line.item && r.rate === line.rate))
      problems.push(`lines[${i}] ${line.item}/${line.rate} isn't one of the 202's rates`);
    if (typeof line.quantity !== "string" || !DECIMAL.test(line.quantity))
      problems.push(`lines[${i}].quantity must be a decimal string`);
    if (!UNITS.includes(line.unit as string))
      problems.push(`lines[${i}].unit ${JSON.stringify(line.unit)} isn't a v1 unit`);
    if (!RFC3339.test(String(line.start)) || !RFC3339.test(String(line.end)))
      problems.push(`lines[${i}] start/end aren't RFC 3339 UTC times`);
    else if (Date.parse(String(line.start)) > Date.parse(String(line.end)))
      problems.push(`lines[${i}] starts after it ends`);
  });
  return problems;
}

const lineKey = (line: UsageLine) => `${line.item}/${line.rate}/${line.unit}`;

export interface UsageTarget {
  /** Rule id prefix: US for the cancelled lease, JU for the real job's. */
  prefix: string;
  leaseId: string;
  rates: RateLine[];
  acceptedAt: number;
  /** When the job completed, or when the run first cancelled the lease. */
  endRef: number;
  row: Row | null;
  facts: ApiFacts | null;
  maxRuntimeSeconds: number;
}

/** Reads usage until it's final and checks it as it goes. */
export async function checkUsage(ctx: Context, target: UsageTarget) {
  const { prefix, leaseId, rates } = target;
  const finalWithin = target.facts?.finalWithinSeconds ?? FINAL_WITHIN_DEFAULT_SECONDS;
  const waitMs = (ctx.options.usageWaitSeconds ?? finalWithin + 120) * 1000;
  const reads: { body: Record<string, unknown>; at: number }[] = [];
  const shapeProblems = new Set<string>();
  const started = ctx.now();
  let final: Record<string, unknown> | null = null;
  ctx.log(`Waiting for ${leaseId} usage to become final (up to ${Math.round(waitMs / 1000)} s)…`);
  for (let i = 0; ; i++) {
    const answer = await ctx.client.call("GET", `/runners/${leaseId}/usage`);
    if (answer.status !== 200) {
      shapeProblems.add(`GET usage ${describe(answer)}`);
    } else {
      usageProblems(answer.body, leaseId, rates).forEach((p) => shapeProblems.add(p));
      const body = answer.body as Record<string, unknown>;
      reads.push({ body, at: ctx.now() });
      if (body.status === "final") {
        final = body;
        break;
      }
    }
    if (ctx.now() - started > waitMs) break;
    await ctx.sleep(i < 12 ? 10_000 : 60_000);
  }

  await ctx.rule(`${prefix}1`, "Usage has the v1 shape", "usage", () => {
    if (shapeProblems.size) fail([...shapeProblems].join("\n       "));
  });
  await ctx.rule(`${prefix}2`, "Accruing quantities never go down", "usage", () => {
    const last = new Map<string, number>();
    for (const { body } of reads) {
      for (const line of (Array.isArray(body.lines) ? body.lines : []) as UsageLine[]) {
        const quantity = Number(line.quantity);
        const before = last.get(lineKey(line));
        if (before !== undefined && quantity < before)
          fail(`${lineKey(line)} went from ${before} to ${quantity}`);
        last.set(lineKey(line), quantity);
      }
    }
  });
  await ctx.rule(`${prefix}3`, `Usage is final within ${finalWithin} s`, "usage", () => {
    if (!final)
      fail(
        `not final after ${Math.round((ctx.now() - started) / 1000)} s; rerun with a longer --usage-wait to keep waiting`,
      );
  });
  await ctx.rule(`${prefix}4`, "Final usage never changes", "usage", async () => {
    if (!final) fail("never final");
    const again = await ctx.client.call("GET", `/runners/${leaseId}/usage`);
    const { as_of: _a, ...before } = final!;
    const { as_of: _b, ...after } = (again.body ?? {}) as Record<string, unknown>;
    if (again.status !== 200 || JSON.stringify(before) !== JSON.stringify(after))
      fail(`re-read differs: ${describe(again)}`);
  });
  await ctx.rule(
    `${prefix}5`,
    "Quantities stay within the billable bound",
    "what-relayrunner-owes",
    () => {
      if (!final) fail("never final");
      if (!target.row) warn("no price row for the bound");
      const bound = billableBound(
        target.acceptedAt,
        target.endRef,
        target.row!,
        target.maxRuntimeSeconds,
      );
      const over: string[] = [];
      for (const line of final!.lines as UsageLine[]) {
        const unitSeconds = UNIT_SECONDS[line.unit];
        const allocated = Number(
          rates.find((r) => r.item === line.item && r.rate === line.rate)?.allocated ?? 0,
        );
        if (!unitSeconds) continue;
        const seconds =
          (Number(line.quantity) * unitSeconds) / Math.max(allocated, Number.MIN_VALUE);
        if (seconds > bound)
          over.push(
            `${lineKey(line)} bills ${seconds.toFixed(0)} s per allocated unit; bound is ${bound} s`,
          );
      }
      if (over.length) warn(`above the bound is not owed: ${over.join("; ")}`);
    },
  );
}
