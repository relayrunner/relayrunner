// An in-memory Provider API v1 that follows the contract, with switches that break one rule each,
// so the tests can show every rule passes on a good provider and catches a broken one.
import type { Gh } from "../context.ts";
import { LEASE_ID } from "../contract.ts";

export type Break =
  | "accepts-unknown-fields"
  | "tombstone-404"
  | "no-key-reused"
  | "echoes-jit"
  | "usage-drops"
  | "never-final"
  | "error-without-outcome"
  | "slow-start"
  | "no-price-api";

export const BASE = "https://fake.example";
export const KEY = "sk_test";
const RATE = "fake-2cpu-linux";
const START_KEYS = new Set([
  "lease_id",
  "customer",
  "shape",
  "github",
  "accept",
  "expires_at",
  "max_runtime_seconds",
]);

interface Lease {
  fingerprint: string;
  body: Record<string, any>;
  status: string;
  acceptedAt: number;
  endedAt: number | null;
  endReason: string | null;
  tombstone?: boolean;
  reads: number;
}

export function fakeProvider(breaks: Break[] = []) {
  let clock = Date.parse("2026-12-16T12:00:00Z");
  const leases = new Map<string, Lease>();
  const has = (b: Break) => breaks.includes(b);
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, extra: Record<string, unknown> = {}) =>
    json(status, {
      error: {
        code,
        message: code.replace("_", " "),
        ...(has("error-without-outcome") ? {} : { outcome: "failed" }),
        ...extra,
      },
    });
  const rates = [{ item: "machine", rate: RATE, allocated: "1" }];
  const statusBody = (id: string, l: Lease) => ({
    lease_id: id,
    customer: l.body.customer ?? null,
    status: l.status,
    rates: l.tombstone ? [] : rates,
    provider_ref: l.tombstone ? null : `vm-${id.slice(-6)}`,
    accepted_at: l.tombstone ? null : iso(l.acceptedAt),
    started_at: null,
    ended_at: l.endedAt === null ? null : iso(l.endedAt),
    end_reason: l.endReason,
    error: null,
  });

  const priceFile = {
    version: 2,
    ...(has("no-price-api")
      ? {}
      : {
          api: { spec_version: "1.0", usage_final_within_seconds: 120, max_runtime_seconds: 21600 },
        }),
    prices: [
      {
        rate: RATE,
        item: "machine",
        basis: "fixed",
        unit: "machine_second",
        price_usd: "0.0001",
        shape: { os: "linux", arch: "x64", images: ["ubuntu-24.04"], cpus: 2, memory_gib: 8 },
        minimum_seconds: 60,
        increment_seconds: 1,
      },
    ],
  };

  async function handle(url: string, init: RequestInit = {}): Promise<Response> {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    if (pathname === "/.well-known/runner-prices.json") return json(200, priceFile);
    const headers = new Headers(init.headers);
    if (headers.get("authorization") !== `Bearer ${KEY}`) return error(401, "unauthenticated");
    const match = pathname.match(/^\/v1\/runners(?:\/([^/]+))?(\/usage)?$/);
    if (!match) return error(404, "not_found");
    const [, id, usage] = match;

    if (method === "POST" && !id) {
      const body = JSON.parse(String(init.body));
      if (!LEASE_ID.test(body.lease_id))
        return error(400, "invalid_request", { field: "lease_id" });
      if (!has("accepts-unknown-fields") && Object.keys(body).some((k) => !START_KEYS.has(k)))
        return error(400, "invalid_request");
      if (body.shape?.os !== "linux") return error(422, "unsupported");
      if (!body.accept?.some((a: any) => a.rates.includes(RATE))) return error(422, "unsupported");
      const fingerprint = JSON.stringify(body);
      const existing = leases.get(body.lease_id);
      if (existing?.tombstone) return error(409, "conflict", { detail_code: "lease_cancelled" });
      if (existing && existing.fingerprint !== fingerprint && !has("no-key-reused"))
        return error(409, "conflict", { detail_code: "key_reused" });
      const lease = existing ?? {
        fingerprint,
        body,
        status: "starting",
        acceptedAt: clock,
        endedAt: null,
        endReason: null,
        reads: 0,
      };
      leases.set(body.lease_id, lease);
      if (has("slow-start")) clock += 11_000;
      const answer = { ...statusBody(body.lease_id, lease), status: "starting" };
      return json(202, has("echoes-jit") ? { ...answer, jit: body.github.jit_config } : answer);
    }
    if (!id) return error(404, "not_found");
    const lease = leases.get(id);
    if (method === "DELETE") {
      if (!lease) {
        if (has("tombstone-404")) return error(404, "not_found");
        const tomb: Lease = {
          fingerprint: "",
          body: {},
          status: "cancelled",
          acceptedAt: clock,
          endedAt: clock,
          endReason: "cancelled",
          tombstone: true,
          reads: 0,
        };
        leases.set(id, tomb);
        return json(200, statusBody(id, tomb));
      }
      if (!["ended", "cancelled", "failed"].includes(lease.status)) {
        lease.status = "cancelled";
        lease.endedAt = clock;
        lease.endReason = searchParams.get("reason") === "not_online" ? "cancelled" : "cancelled";
      }
      return json(200, statusBody(id, lease));
    }
    if (!lease) return error(404, "not_found");
    if (!usage) return json(200, statusBody(id, lease));
    lease.reads++;
    if (lease.tombstone)
      return json(200, {
        lease_id: id,
        customer: null,
        status: "final",
        as_of: iso(clock),
        lines: [],
      });
    const end = lease.endedAt ?? clock;
    const seconds = Math.max(60, Math.ceil((end - lease.acceptedAt) / 1000));
    const final = lease.endedAt !== null && clock - lease.endedAt >= 30_000 && !has("never-final");
    const quantity = has("usage-drops") && lease.reads === 2 ? 1 : seconds;
    return json(200, {
      lease_id: id,
      customer: lease.body.customer,
      status: final ? "final" : "accruing",
      as_of: iso(clock),
      lines: [
        {
          item: "machine",
          rate: RATE,
          quantity: String(quantity),
          unit: "machine_second",
          start: iso(lease.acceptedAt),
          end: iso(end),
        },
      ],
    });
  }

  /** GitHub, as far as the real-job rules use it: the dispatched job runs at once and ends the lease. */
  let label = "";
  const gh: Gh = async (args) => {
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    if (path.endsWith("/generate-jitconfig")) {
      label = args.find((a) => a.startsWith("name="))!.slice(5);
      return { runner: { id: 7 }, encoded_jit_config: "REAL-JIT-CONFIG" };
    }
    if (path.endsWith("/dispatches")) {
      for (const lease of leases.values())
        if (lease.body.github?.runner_name === label) {
          lease.status = "ended";
          lease.endReason = "completed";
          lease.endedAt = clock + 25_000;
        }
      return null;
    }
    if (path.endsWith("/actions/runners/7")) {
      if (args.includes("DELETE")) return null;
      throw new Error("gh: Not Found (HTTP 404)");
    }
    if (path.includes("/runs?")) return { workflow_runs: [{ id: 1, created_at: iso(clock) }] };
    if (path.endsWith("/jobs"))
      return {
        jobs: [{ runner_name: label, completed_at: iso(clock + 25_000), conclusion: "success" }],
      };
    return { default_branch: "main" };
  };

  return {
    fetch: handle,
    gh,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
}
