// Runs every rule against one provider, in order, and returns the report.
import { type Answer, Client, describe, isObject } from "./client.ts";
import {
  END_REASONS,
  ERROR_STATUS,
  OUTCOMES,
  PRICE_FILE_PATH,
  RFC3339,
  START_BUDGET_MS,
  TERMINAL,
  UNIT_SECONDS,
  newCustomer,
  newLeaseId,
} from "./contract.ts";
import { type ApiFacts, pickPrice, readApi, readPrices, type ListedPrice } from "./prices.ts";
import { fail, type Report, type RuleResult, skip, Verdict, warn } from "./report.ts";
import { checkUsage } from "./usage.ts";
import { runJob } from "./job.ts";
import { type Context, expectError, leaseProblems, type Options, startBody } from "./context.ts";

export type { Options };

/** Whether a price's machine fits a start's shape: same os and arch, at least its cpus and memory. */
function fits(price: ListedPrice, shape: Record<string, unknown>): boolean {
  return (
    price.shape.os === shape.os &&
    price.shape.arch === shape.arch &&
    (typeof shape.cpus !== "number" ||
      price.shape.cpus === undefined ||
      price.shape.cpus >= shape.cpus) &&
    (typeof shape.memory_gib !== "number" ||
      price.shape.memory_gib === undefined ||
      price.shape.memory_gib >= shape.memory_gib)
  );
}

/** A price for one second of its unit, to compare prices listed per minute and per second. */
const perSecond = (price: ListedPrice) => Number(price.priceUsd) / (UNIT_SECONDS[price.unit] ?? 1);

/** The price a lease gets: the cheapest routed standard machine that fits the shape. */
function cheapestFit(routed: ListedPrice[], shape: Record<string, unknown>): ListedPrice | null {
  const fitting = routed.filter((r) => r.item === "machine" && r.tier === null && fits(r, shape));
  if (fitting.length === 0) return null;
  return fitting.reduce((best, r) =>
    perSecond(r) < perSecond(best) || (perSecond(r) === perSecond(best) && r.key < best.key)
      ? r
      : best,
  );
}

export async function run(options: Options): Promise<Report> {
  const base = options.base.replace(/\/+$/, "");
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
  let price: ListedPrice | null = null;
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
  let routed: ListedPrice[] = [];
  await ctx.rule("PF3", "Every price is well formed", "price-file", () => {
    if (!file) skip("no price file");
    if (!Array.isArray(file!.prices) || file!.prices.length === 0)
      fail("prices must be a list with at least one price");
    const read = readPrices(file!.prices as unknown[]);
    routed = read.listed;
    if (read.broken.length) fail(read.broken.join("\n       "));
  });
  await ctx.rule("PF4", "Prices RelayRunner can route", "price-file", () => {
    if (!file || !Array.isArray(file.prices)) skip("no prices");
    const read = readPrices(file!.prices as unknown[]);
    if (read.listed.length === 0)
      fail(
        `no price RelayRunner can route${read.unrouted.length ? `:\n       ${read.unrouted.join("\n       ")}` : ""}`,
      );
    price = pickPrice(routed, options.price);
    if (!price) fail(`--price ${options.price} isn't a routed price in the price file`);
    if (read.unrouted.length) warn(`using ${price!.key}; not routed: ${read.unrouted.join("; ")}`);
  });

  // Auth and lookups. These use lease ids nobody has started.
  await ctx.rule("AU1", "No key → 401 unauthenticated", "introduction", async () => {
    expectError(
      await client.call("GET", `/runners/${newLeaseId()}`, { key: null }),
      "unauthenticated",
    );
  });
  await ctx.rule("AU2", "Wrong key → 401 unauthenticated", "introduction", async () => {
    expectError(
      await client.call("GET", `/runners/${newLeaseId()}`, { key: "provider-check-wrong-key" }),
      "unauthenticated",
    );
  });
  await ctx.rule("GT1", "Unknown lease → 404 not_found", "getrunner", async () => {
    expectError(await client.call("GET", `/runners/${newLeaseId()}`), "not_found");
  });

  // Bad starts. Each should be refused before anything starts.
  const badStart = async (body: Record<string, unknown>, code: string) => {
    const leaseId = body.lease_id as string;
    const answer = await client.call("POST", "/runners", { body, idempotencyKey: leaseId });
    await stopIfStarted(answer, leaseId);
    expectError(answer, code);
  };
  await ctx.rule("VA1", "Malformed lease_id → 400 invalid_request", "introduction", async () => {
    const body = startBody(ctx, price, facts);
    await badStart({ ...body, lease_id: "lse-NOT-A-LEASE" }, "invalid_request");
  });
  await ctx.rule("VA2", "Unknown request field → 400 invalid_request", "introduction", async () => {
    await badStart(
      { ...startBody(ctx, price, facts), x_provider_check_unknown: true },
      "invalid_request",
    );
  });
  await ctx.rule("VA3", "Shape you don't offer → 422 unsupported", "startrunner", async () => {
    const body = startBody(ctx, price, facts);
    await badStart({ ...body, shape: { ...body.shape, os: "plan9" } }, "unsupported");
  });
  await ctx.rule(
    "VA4",
    "Shape bigger than any listed machine → 422 unsupported",
    "startrunner",
    async () => {
      const most = Math.max(0, ...routed.map((r) => r.shape.cpus ?? 0));
      await badStart(startBody(ctx, price, facts, { cpus: most + 1024 }), "unsupported");
    },
  );

  // Cancel before start: a tombstone.
  const tombstone = newLeaseId();
  const tombstoned = await ctx.rule(
    "CN1",
    "DELETE of an unseen lease → 200 cancelled",
    "cancelrunner",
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
    "cancelrunner",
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
    "startrunner",
    async () => {
      needsTombstone();
      const body = startBody(ctx, price, facts, { leaseId: tombstone });
      const answer = await client.call("POST", "/runners", { body, idempotencyKey: tombstone });
      await stopIfStarted(answer, tombstone);
      expectError(answer, "conflict", "lease_cancelled");
    },
  );
  await ctx.rule("CN4", "Second DELETE → 200, still cancelled", "cancelrunner", async () => {
    needsTombstone();
    const again = await client.call("DELETE", `/runners/${tombstone}?reason=not_needed`);
    if (again.status !== 200 || (again.body as { status?: string })?.status !== "cancelled")
      fail(`expected 200 cancelled, ${describe(again)}`);
  });
  await ctx.rule(
    "CN5",
    "Unknown cancel reason → treated as not_needed",
    "cancelrunner",
    async () => {
      const leaseId = newLeaseId();
      ctx.leases.push(leaseId);
      const answer = await client.call(
        "DELETE",
        `/runners/${leaseId}?reason=provider_check_future_reason`,
      );
      if (answer.status !== 200 || (answer.body as { status?: string })?.status !== "cancelled")
        fail(`expected 200 cancelled, ${describe(answer)}`);
    },
  );

  // One real start, with a JIT config no runner can register with, cancelled at once.
  if (options.noStart) {
    for (const [id, title] of [
      ["ST1", "Start → 202 within 10 s"],
      ["US1", "Usage"],
    ])
      results.push({ id, title, outcome: "skip", detail: "--no-start", doc: "startrunner" });
  } else {
    await startAndCancel(ctx, price, facts, routed);
  }

  if (options.repo) {
    await runJob(ctx, options.repo, price, facts);
  } else {
    results.push({
      id: "JB1",
      title: "Real job",
      outcome: "skip",
      detail: "pass --repo owner/name to run one",
      doc: "startrunner",
    });
  }

  // Across the whole run.
  await ctx.rule("ER1", "Every error body has the v1 shape", "introduction", () => {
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
  await ctx.rule("SE1", "No answer sends a JIT config back", "introduction", () => {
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
  price: ListedPrice | null,
  facts: ApiFacts | null,
  routed: ListedPrice[],
) {
  const { client } = ctx;
  if (!price) {
    ctx.results.push({
      id: "ST1",
      title: "Start → 202 within 10 s",
      outcome: "skip",
      detail: "no routed price to start at",
      doc: "startrunner",
    });
    return;
  }
  const body = startBody(ctx, price, facts);
  const leaseId = body.lease_id;
  let accepted: Record<string, unknown> | null = null;
  await ctx.rule("ST1", "Start → 202 within 10 s", "startrunner", async () => {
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
    if (problems.length) fail(problems.join("; "));
    if (answer.ms > START_BUDGET_MS) fail(`answered in ${answer.ms} ms`);
  });
  if (!accepted) {
    ctx.results.push({
      id: "ST2",
      title: "Remaining start and usage rules",
      outcome: "skip",
      detail: "ST1 got no 202",
      doc: "startrunner",
    });
    return;
  }
  const first = accepted as Record<string, unknown>;
  await ctx.rule("ST2", "Same start again → the same 202", "startrunner", async () => {
    const again = await client.call("POST", "/runners", { body, idempotencyKey: leaseId });
    if (again.status !== 202) fail(`expected 202, ${describe(again)}`);
    const b = again.body as Record<string, unknown>;
    for (const key of ["lease_id", "customer", "provider_ref", "accepted_at"])
      if (b?.[key] !== first[key])
        fail(`${key} changed: ${JSON.stringify(first[key])} → ${JSON.stringify(b?.[key])}`);
  });
  await ctx.rule("ST3", "Same lease, different body → 409 key_reused", "startrunner", async () => {
    const other = { ...body, max_runtime_seconds: body.max_runtime_seconds - 1 };
    expectError(
      await client.call("POST", "/runners", { body: other, idempotencyKey: leaseId }),
      "conflict",
      "key_reused",
    );
  });
  await ctx.rule("ST4", "Status reads back the lease", "getrunner", async () => {
    const answer = await client.call("GET", `/runners/${leaseId}`);
    if (answer.status !== 200) fail(`expected 200, ${describe(answer)}`);
    const problems = leaseProblems(answer.body, leaseId);
    const b = answer.body as Record<string, unknown>;
    if (b?.customer !== ctx.customer) problems.push("customer isn't the one sent");
    if (problems.length) fail(problems.join("; "));
  });
  let cancelledAt = ctx.now();
  await ctx.rule("ST5", "Cancel → 200 and a final status", "cancelrunner", async () => {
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
    acceptedAt: Date.parse(String(first.accepted_at)),
    endRef: cancelledAt,
    price: cheapestFit(routed, body.shape) ?? price,
    facts,
    maxRuntimeSeconds: body.max_runtime_seconds,
  });
}
