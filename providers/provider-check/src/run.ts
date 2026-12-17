// Runs every rule against one provider, in order, and returns the report.
import { type Answer, Client, describe, isObject } from "./client.ts";
import {
  DECIMAL,
  END_REASONS,
  ERROR_STATUS,
  OUTCOMES,
  PRICE_FILE_PATH,
  RFC3339,
  START_BUDGET_MS,
  TERMINAL,
  newCustomer,
  newLeaseId,
} from "./contract.ts";
import { type ApiFacts, pickRow, readApi, readRows, type Row } from "./prices.ts";
import { fail, type Report, type RuleResult, skip, Verdict, warn } from "./report.ts";
import { checkUsage, type RateLine } from "./usage.ts";
import { runJob } from "./job.ts";
import { type Context, expectError, leaseProblems, type Options, startBody } from "./context.ts";

export type { Options };

/** Whether a price row's machine fits a start's shape: same os and arch, at least its cpus and memory. */
function fits(row: Row, shape: Record<string, unknown>): boolean {
  return (
    row.shape.os === shape.os &&
    row.shape.arch === shape.arch &&
    (typeof shape.cpus !== "number" ||
      row.shape.cpus === undefined ||
      row.shape.cpus >= shape.cpus) &&
    (typeof shape.memory_gib !== "number" ||
      row.shape.memory_gib === undefined ||
      row.shape.memory_gib >= shape.memory_gib)
  );
}

/** A row's price for one second of its unit, to compare rows priced per hour and per second. */
const perSecond = (row: Row) => Number(row.priceUsd) / (row.unit.endsWith("_hour") ? 3600 : 1);

/** Problems with a 202's rates: each must be the cheapest routed machine row that fits the shape. */
function rateProblems(rates: unknown, routed: Row[], shape: Record<string, unknown>): string[] {
  if (!Array.isArray(rates) || rates.length === 0) return ["rates must be a non-empty list"];
  const fitting = routed.filter((r) => r.item === "machine" && fits(r, shape));
  const least = Math.min(...fitting.map(perSecond));
  const cheapest = fitting.filter((r) => perSecond(r) === least).map((r) => r.rate);
  return rates.flatMap((line, i) => {
    if (!isObject(line)) return [`rates[${i}] isn't an object`];
    const row = routed.find((r) => r.item === line.item && r.rate === line.rate);
    const problems: string[] = [];
    if (!row)
      problems.push(`rates[${i}] ${line.item}/${line.rate} isn't a routed row of your price file`);
    else if (!fits(row, shape))
      problems.push(`rates[${i}] ${line.rate}'s shape doesn't fit the shape sent`);
    else if (!cheapest.includes(row.rate))
      problems.push(
        `rates[${i}] ${line.rate} isn't your cheapest row that fits (${cheapest.join(" or ")})`,
      );
    if (typeof line.allocated !== "string" || !DECIMAL.test(line.allocated))
      problems.push(`rates[${i}].allocated must be a decimal string`);
    return problems;
  });
}

export async function run(options: Options): Promise<Report> {
  const base = options.base.replace(/\/+$/, "").replace(/\/v1$/, "");
  const now = options.now ?? Date.now;
  const results: RuleResult[] = [];
  const ctx: Context = {
    client: new Client(base, options.key, options.fetch, now),
    options,
    now,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    log: options.log ?? (() => {}),
    customer: newCustomer(),
    leases: [],
    secrets: [],
    results,
    async rule(id, title, doc, check) {
      try {
        await check();
        results.push({ id, title, outcome: "pass", doc });
        return true;
      } catch (error) {
        if (error instanceof Verdict) {
          results.push({ id, title, outcome: error.outcome, detail: error.message, doc });
          return error.outcome === "warn";
        }
        results.push({
          id,
          title,
          outcome: "fail",
          detail: error instanceof Error ? error.message : String(error),
          doc,
        });
        return false;
      }
    },
  };
  const { client } = ctx;

  // A start that should have been refused but wasn't: stop it, so the run leaves nothing running.
  const stopIfStarted = async (answer: Answer, leaseId: string) => {
    if (answer.status >= 200 && answer.status < 300) {
      ctx.leases.push(leaseId);
      await client.call("DELETE", `/runners/${leaseId}?reason=not_needed`);
    }
  };

  // Price file.
  let file: Record<string, unknown> | null = null;
  let facts: ApiFacts | null = null;
  let row: Row | null = null;
  const pricesUrl = options.pricesUrl ?? `${new URL(base).origin}${PRICE_FILE_PATH}`;
  await ctx.rule("PF1", "Price file is public and version 2", "price-file", async () => {
    const answer = await client.get(pricesUrl);
    if (answer.status !== 200) fail(`GET ${pricesUrl} ${describe(answer)}`);
    if (!isObject(answer.body)) fail(`${pricesUrl} isn't a JSON object`);
    file = answer.body as Record<string, unknown>;
    if (file.version !== 2) fail(`version is ${JSON.stringify(file.version)}, expected 2`);
  });
  await ctx.rule("PF2", "Price file states the API facts", "price-file", () => {
    if (!file) skip("no price file");
    const read = readApi(file!);
    facts = read.facts;
    if (read.problems.length) fail(read.problems.join("; "));
    if (read.notes.length) warn(read.notes.join("; "));
  });
  let routed: Row[] = [];
  await ctx.rule("PF3", "Every price row is well formed", "price-file", () => {
    if (!file) skip("no price file");
    if (!Array.isArray(file!.prices) || file!.prices.length === 0)
      fail("prices must be a list with at least one row");
    const read = readRows(file!.prices as unknown[]);
    routed = read.rows;
    if (read.broken.length) fail(read.broken.join("\n       "));
  });
  await ctx.rule("PF4", "Rows RelayRunner can route", "price-file", () => {
    if (!file || !Array.isArray(file.prices)) skip("no price rows");
    const read = readRows(file!.prices as unknown[]);
    if (read.rows.length === 0)
      fail(
        `no row RelayRunner can route${read.unrouted.length ? `:\n       ${read.unrouted.join("\n       ")}` : ""}`,
      );
    row = pickRow(routed, options.rate);
    if (!row) fail(`--rate ${options.rate} isn't a routed row in the price file`);
    if (read.unrouted.length) warn(`using ${row!.rate}; not routed: ${read.unrouted.join("; ")}`);
  });

  // Auth and lookups. These use lease ids nobody has started.
  await ctx.rule("AU1", "No key → 401 unauthenticated", "conventions", async () => {
    expectError(
      await client.call("GET", `/runners/${newLeaseId()}`, { key: null }),
      "unauthenticated",
    );
  });
  await ctx.rule("AU2", "Wrong key → 401 unauthenticated", "conventions", async () => {
    expectError(
      await client.call("GET", `/runners/${newLeaseId()}`, { key: "provider-check-wrong-key" }),
      "unauthenticated",
    );
  });
  await ctx.rule("GT1", "Unknown lease → 404 not_found", "get-a-runners-status", async () => {
    expectError(await client.call("GET", `/runners/${newLeaseId()}`), "not_found");
  });

  // Bad starts. Each should be refused before anything starts.
  const badStart = async (body: Record<string, unknown>, code: string) => {
    const leaseId = body.lease_id as string;
    const answer = await client.call("POST", "/runners", { body, idempotencyKey: leaseId });
    await stopIfStarted(answer, leaseId);
    expectError(answer, code);
  };
  await ctx.rule("VA1", "Malformed lease_id → 400 invalid_request", "conventions", async () => {
    const body = startBody(ctx, row, facts);
    await badStart({ ...body, lease_id: "lse-NOT-A-LEASE" }, "invalid_request");
  });
  await ctx.rule("VA2", "Unknown request field → 400 invalid_request", "conventions", async () => {
    await badStart(
      { ...startBody(ctx, row, facts), x_provider_check_unknown: true },
      "invalid_request",
    );
  });
  await ctx.rule("VA3", "Shape you don't offer → 422 unsupported", "start-a-runner", async () => {
    const body = startBody(ctx, row, facts);
    await badStart({ ...body, shape: { ...body.shape, os: "plan9" } }, "unsupported");
  });
  await ctx.rule(
    "VA4",
    "Shape bigger than any row → 422 unsupported",
    "start-a-runner",
    async () => {
      const most = Math.max(0, ...routed.map((r) => r.shape.cpus ?? 0));
      await badStart(startBody(ctx, row, facts, { cpus: most + 1024 }), "unsupported");
    },
  );

  // Cancel before start: a tombstone.
  const tombstone = newLeaseId();
  const tombstoned = await ctx.rule(
    "CN1",
    "DELETE of an unseen lease → 200 cancelled",
    "cancel",
    async () => {
      ctx.leases.push(tombstone);
      const answer = await client.call("DELETE", `/runners/${tombstone}?reason=not_needed`);
      if (answer.status !== 200) fail(`expected 200, ${describe(answer)}`);
      const problems = leaseProblems(answer.body, tombstone);
      if (problems.length) fail(problems.join("; "));
      if ((answer.body as { status: string }).status !== "cancelled")
        fail(`status is ${(answer.body as { status: string }).status}, expected cancelled`);
    },
  );
  const needsTombstone = () => {
    if (!tombstoned) skip("CN1 left no tombstone");
  };
  await ctx.rule(
    "CN2",
    "Tombstone reads back cancelled, usage final with no lines",
    "cancel",
    async () => {
      needsTombstone();
      const status = await client.call("GET", `/runners/${tombstone}`);
      if (status.status !== 200 || (status.body as { status?: string })?.status !== "cancelled")
        fail(`GET: expected 200 cancelled, ${describe(status)}`);
      const usage = await client.call("GET", `/runners/${tombstone}/usage`);
      const body = usage.body as { status?: string; lines?: unknown[] } | null;
      if (
        usage.status !== 200 ||
        body?.status !== "final" ||
        !Array.isArray(body.lines) ||
        body.lines.length !== 0
      )
        fail(`usage: expected 200 final with lines [], ${describe(usage)}`);
    },
  );
  await ctx.rule(
    "CN3",
    "Start after the tombstone → 409 lease_cancelled",
    "start-a-runner",
    async () => {
      needsTombstone();
      const body = startBody(ctx, row, facts, { leaseId: tombstone });
      const answer = await client.call("POST", "/runners", { body, idempotencyKey: tombstone });
      await stopIfStarted(answer, tombstone);
      expectError(answer, "conflict", "lease_cancelled");
    },
  );
  await ctx.rule("CN4", "Second DELETE → 200, still cancelled", "cancel", async () => {
    needsTombstone();
    const again = await client.call("DELETE", `/runners/${tombstone}?reason=not_needed`);
    if (again.status !== 200 || (again.body as { status?: string })?.status !== "cancelled")
      fail(`expected 200 cancelled, ${describe(again)}`);
  });
  await ctx.rule("CN5", "Unknown cancel reason → treated as not_needed", "cancel", async () => {
    const leaseId = newLeaseId();
    ctx.leases.push(leaseId);
    const answer = await client.call(
      "DELETE",
      `/runners/${leaseId}?reason=provider_check_future_reason`,
    );
    if (answer.status !== 200 || (answer.body as { status?: string })?.status !== "cancelled")
      fail(`expected 200 cancelled, ${describe(answer)}`);
  });

  // One real start, with a JIT config no runner can register with, cancelled at once.
  if (options.noStart) {
    for (const [id, title] of [
      ["ST1", "Start → 202 within 10 s"],
      ["US1", "Usage"],
    ])
      results.push({ id, title, outcome: "skip", detail: "--no-start", doc: "start-a-runner" });
  } else {
    await startAndCancel(ctx, row, facts, routed);
  }

  if (options.repo) {
    await runJob(ctx, options.repo, row, facts);
  } else {
    results.push({
      id: "JB1",
      title: "Real job",
      outcome: "skip",
      detail: "pass --repo owner/name to run one",
      doc: "start-a-runner",
    });
  }

  // Across the whole run.
  await ctx.rule("ER1", "Every error body has the v1 shape", "errors", () => {
    const problems = client.seen
      .filter((answer) => answer.status >= 400)
      .flatMap((answer) => {
        const where = `${answer.method} ${answer.path.replace(/\?.*/, "")} → ${answer.status}`;
        const error =
          isObject(answer.body) && isObject(answer.body.error) ? answer.body.error : null;
        if (!error) return [`${where}: body isn't {"error":{…}}`];
        const out: string[] = [];
        if (!(String(error.code) in ERROR_STATUS))
          out.push(`${where}: code ${JSON.stringify(error.code)} isn't a v1 code`);
        else if (ERROR_STATUS[String(error.code)] !== answer.status)
          out.push(`${where}: ${error.code} goes with ${ERROR_STATUS[String(error.code)]}`);
        if (typeof error.message !== "string" || !error.message) out.push(`${where}: no message`);
        if (!OUTCOMES.includes(error.outcome as string))
          out.push(`${where}: outcome ${JSON.stringify(error.outcome)}`);
        return out;
      });
    if (problems.length) fail([...new Set(problems)].join("\n       "));
  });
  await ctx.rule("SE1", "No answer sends a JIT config back", "conventions", () => {
    const leaked = client.seen.filter((answer) =>
      ctx.secrets.some((secret) => answer.text.includes(secret)),
    );
    if (leaked.length)
      fail(`in ${[...new Set(leaked.map((a) => `${a.method} ${a.path}`))].join(", ")}`);
  });

  return { base, results, leases: [...new Set(ctx.leases)] };
}

/** ST1–ST6 and US1–US5 on one lease started with a fake JIT config. */
async function startAndCancel(
  ctx: Context,
  row: Row | null,
  facts: ApiFacts | null,
  routed: Row[],
) {
  const { client } = ctx;
  if (!row) {
    ctx.results.push({
      id: "ST1",
      title: "Start → 202 within 10 s",
      outcome: "skip",
      detail: "no routed price row to start at",
      doc: "start-a-runner",
    });
    return;
  }
  const body = startBody(ctx, row, facts);
  const leaseId = body.lease_id;
  let accepted: Record<string, unknown> | null = null;
  await ctx.rule("ST1", "Start → 202 within 10 s", "start-a-runner", async () => {
    const answer = await client.call("POST", "/runners", { body, idempotencyKey: leaseId });
    if (answer.status >= 200 && answer.status < 300) ctx.leases.push(leaseId);
    if (answer.status !== 202) fail(`expected 202, ${describe(answer)}`);
    accepted = answer.body as Record<string, unknown>;
    const problems: string[] = [];
    if (!isObject(accepted)) fail("body isn't a JSON object");
    if (accepted!.lease_id !== leaseId) problems.push("lease_id isn't the one sent");
    if (accepted!.customer !== ctx.customer) problems.push("customer isn't the one sent");
    if (accepted!.status !== "starting")
      problems.push(`status is ${JSON.stringify(accepted!.status)}, expected starting`);
    if (typeof accepted!.provider_ref !== "string") problems.push("no provider_ref");
    if (!RFC3339.test(String(accepted!.accepted_at)))
      problems.push("accepted_at isn't an RFC 3339 UTC time");
    problems.push(...rateProblems(accepted!.rates, routed, body.shape));
    if (problems.length) fail(problems.join("; "));
    if (answer.ms > START_BUDGET_MS) fail(`answered in ${answer.ms} ms`);
  });
  if (!accepted) {
    ctx.results.push({
      id: "ST2",
      title: "Remaining start and usage rules",
      outcome: "skip",
      detail: "ST1 got no 202",
      doc: "start-a-runner",
    });
    return;
  }
  const first = accepted as Record<string, unknown>;
  await ctx.rule("ST2", "Same start again → the same 202", "start-a-runner", async () => {
    const again = await client.call("POST", "/runners", { body, idempotencyKey: leaseId });
    if (again.status !== 202) fail(`expected 202, ${describe(again)}`);
    const b = again.body as Record<string, unknown>;
    for (const key of ["lease_id", "customer", "provider_ref", "accepted_at"])
      if (b?.[key] !== first[key])
        fail(`${key} changed: ${JSON.stringify(first[key])} → ${JSON.stringify(b?.[key])}`);
    if (JSON.stringify(b.rates) !== JSON.stringify(first.rates)) fail("rates changed");
  });
  await ctx.rule(
    "ST3",
    "Same lease, different body → 409 key_reused",
    "start-a-runner",
    async () => {
      const other = { ...body, max_runtime_seconds: body.max_runtime_seconds - 1 };
      expectError(
        await client.call("POST", "/runners", { body: other, idempotencyKey: leaseId }),
        "conflict",
        "key_reused",
      );
    },
  );
  await ctx.rule("ST4", "Status reads back the lease", "get-a-runners-status", async () => {
    const answer = await client.call("GET", `/runners/${leaseId}`);
    if (answer.status !== 200) fail(`expected 200, ${describe(answer)}`);
    const problems = leaseProblems(answer.body, leaseId);
    const b = answer.body as Record<string, unknown>;
    if (b?.customer !== ctx.customer) problems.push("customer isn't the one sent");
    if (JSON.stringify(b?.rates) !== JSON.stringify(first.rates))
      problems.push("rates differ from the 202's");
    if (problems.length) fail(problems.join("; "));
  });
  let cancelledAt = ctx.now();
  await ctx.rule("ST5", "Cancel → 200 and a final status", "cancel", async () => {
    cancelledAt = ctx.now();
    const answer = await client.call("DELETE", `/runners/${leaseId}?reason=not_online`);
    if (answer.status !== 200) fail(`expected 200, ${describe(answer)}`);
    const problems = leaseProblems(answer.body, leaseId);
    if (problems.length) fail(problems.join("; "));
    // The provider may still be stopping the machine: wait for a final status.
    let status = (answer.body as { status: string }).status;
    let latest = answer;
    for (let i = 0; i < 30 && !TERMINAL.includes(status); i++) {
      await ctx.sleep(2_000);
      latest = await client.call("GET", `/runners/${leaseId}`);
      status = (latest.body as { status?: string })?.status ?? "";
    }
    if (!TERMINAL.includes(status)) fail(`still ${status} 60 s after the DELETE`);
    const reason = (latest.body as { end_reason?: unknown }).end_reason;
    if (status !== "failed" && (typeof reason !== "string" || !reason))
      fail(`${status} with no end_reason`);
    const again = await client.call("DELETE", `/runners/${leaseId}?reason=not_online`);
    if (again.status !== 200 || (again.body as { status?: string })?.status !== status)
      fail(
        `a second DELETE moved it from ${status} to ${String((again.body as { status?: string })?.status)}; a final status never changes`,
      );
    if (typeof reason === "string" && !END_REASONS.includes(reason))
      warn(`end_reason ${reason} isn't a v1 value yet`);
  });
  await checkUsage(ctx, {
    prefix: "US",
    leaseId,
    rates: first.rates as RateLine[],
    acceptedAt: Date.parse(String(first.accepted_at)),
    endRef: cancelledAt,
    row,
    facts,
    maxRuntimeSeconds: body.max_runtime_seconds,
  });
}
