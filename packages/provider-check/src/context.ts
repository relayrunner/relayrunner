// What every rule shares: the options, the client, the clock, and the helpers that build requests
// and read answers.
import { type Answer, type Client, describe, type Fetch, isObject } from "./client.ts";
import { ERROR_STATUS, LEASE_STATUSES, newLeaseId, RFC3339 } from "./contract.ts";
import type { ApiFacts, Row } from "./prices.ts";
import { fail, type RuleResult } from "./report.ts";

/** `gh api <args>`, parsed as JSON (null for an empty answer). Rejects on a non-2xx. */
export type Gh = (args: string[]) => Promise<unknown>;

export interface Options {
  /** The provider's base URL; paths go under `{base}/v1`. */
  base: string;
  key: string;
  /** The price file. Default: `{origin of base}/.well-known/runner-prices.json`. */
  pricesUrl?: string;
  /** The rate to start leases at. Default: the cheapest routed machine row. */
  rate?: string;
  /** Skip every rule that starts compute. */
  noStart?: boolean;
  /** A repo the caller admins, for the real-job rules. Leave out to skip them. */
  repo?: string;
  /** How long to wait for usage to become final. Default: the price file's window + 2 minutes. */
  usageWaitSeconds?: number;
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  gh?: Gh;
  /** Progress lines while the run waits. */
  log?: (line: string) => void;
}

export interface Context {
  client: Client;
  options: Options;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  customer: string;
  leases: string[];
  /** JIT configs the run sent, which must never come back. */
  secrets: string[];
  results: RuleResult[];
  rule: (
    id: string,
    title: string,
    doc: string,
    check: () => Promise<void> | void,
  ) => Promise<boolean>;
}

/** A fake JIT config: looks like one, but no runner can register with it. */
const fakeJit = () =>
  Buffer.from(
    JSON.stringify({
      ".runner": `provider-check-${newLeaseId().slice(4)}`,
      ".credentials": "none",
    }),
  ).toString("base64");

export function startBody(
  ctx: Context,
  row: Row | null,
  facts: ApiFacts | null,
  extra: {
    leaseId?: string;
    jit?: string;
    runnerName?: string;
    repository?: string;
    rate?: string;
  } = {},
) {
  const leaseId = extra.leaseId ?? newLeaseId();
  const jit = extra.jit ?? fakeJit();
  ctx.secrets.push(jit);
  const shape: Record<string, unknown> = {
    os: row?.shape.os ?? "linux",
    arch: row?.shape.arch ?? "x64",
  };
  if (row?.shape.images?.[0]) shape.image = row.shape.images[0];
  if (row?.shape.cpus) shape.cpus = row.shape.cpus;
  if (row?.shape.memory_gib) shape.memory_gib = row.shape.memory_gib;
  return {
    lease_id: leaseId,
    customer: ctx.customer,
    shape,
    github: {
      repository: extra.repository ?? "relayrunner/provider-check",
      workflow_run_id: 1,
      run_attempt: 1,
      workflow_job_id: 1,
      runner_name: extra.runnerName ?? `provider-check-${leaseId.slice(-8)}`,
      jit_config: jit,
    },
    accept: [
      {
        item: row?.item ?? "machine",
        rates: [extra.rate ?? row?.rate ?? "provider-check-unknown"],
      },
    ],
    expires_at: new Date(ctx.now() + 5 * 60_000).toISOString().replace(/\.\d+Z$/, "Z"),
    max_runtime_seconds: Math.min(facts?.maxRuntimeSeconds ?? 900, 900),
  };
}

/** Fails unless `answer` is the error `code` at its status. */
export function expectError(answer: Answer, code: string, detailCode?: string) {
  const error = isObject(answer.body) && isObject(answer.body.error) ? answer.body.error : null;
  if (answer.status !== ERROR_STATUS[code] || error?.code !== code)
    fail(
      `expected ${ERROR_STATUS[code]} ${code}${detailCode ? `/${detailCode}` : ""}, ${describe(answer)}`,
    );
  if (detailCode && error?.detail_code !== detailCode)
    fail(`expected detail_code ${detailCode}, ${describe(answer)}`);
}

/** Problems with a lease's status body (from GET, DELETE). */
export function leaseProblems(body: unknown, leaseId: string): string[] {
  if (!isObject(body)) return ["not a JSON object"];
  const problems: string[] = [];
  if (body.lease_id !== leaseId) problems.push(`lease_id is ${JSON.stringify(body.lease_id)}`);
  if (!LEASE_STATUSES.includes(body.status as string))
    problems.push(`status ${JSON.stringify(body.status)} isn't a v1 status`);
  for (const key of ["accepted_at", "started_at", "ended_at"])
    if (body[key] !== undefined && body[key] !== null && !RFC3339.test(String(body[key])))
      problems.push(`${key} isn't an RFC 3339 UTC time`);
  if (
    body.end_reason !== undefined &&
    body.end_reason !== null &&
    typeof body.end_reason !== "string"
  )
    problems.push("end_reason must be a string or null");
  return problems;
}
